// Cloudflare Worker: worker.js
// Serves static assets & handles APIs for Customer, Rider, Shop (Butcher), and Admin portals

const ADMIN_SECRET_KEY = "amorelot2026"; // Master Admin Secret Key (Emergency Fallback)

function corsHeaders(request) {
  let origin = '*';
  let allowCreds = false;
  if (request && typeof request.headers?.get === 'function') {
    const o = request.headers.get('Origin');
    if (o) {
      origin = o;
      allowCreds = true;
    }
  }
  const headers = {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Admin-Key, Authorization, X-Session-Token",
    "Content-Type": "application/json",
    "Cache-Control": "no-cache, no-store, must-revalidate"
  };
  if (allowCreds) {
    headers["Access-Control-Allow-Credentials"] = "true";
  }
  return headers;
}

// ── CUSTOMER WEB CRYPTO HELPERS (PBKDF2 SHA-256) ──
function hexToUint8Array(hex) {
  const cleanHex = String(hex || '').trim();
  const len = cleanHex.length;
  const bytes = new Uint8Array(len / 2);
  for (let i = 0; i < len; i += 2) {
    bytes[i / 2] = parseInt(cleanHex.substring(i, i + 2), 16);
  }
  return bytes;
}

function uint8ArrayToHex(bytes) {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
}

async function hashCustomerPassword(password, saltHex, iterations = 20000) {
  const salt = saltHex 
    ? hexToUint8Array(saltHex) 
    : crypto.getRandomValues(new Uint8Array(16));
  
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw", enc.encode(password), "PBKDF2", false, ["deriveBits", "deriveKey"]
  );
  const key = await crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    keyMaterial,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    true,
    ["sign"]
  );
  const exported = await crypto.subtle.exportKey("raw", key);
  return {
    hash: uint8ArrayToHex(new Uint8Array(exported)),
    salt: uint8ArrayToHex(salt),
  };
}

function getCustomerSessionToken(request) {
  const cookie = request.headers.get('Cookie') || '';
  const match = cookie.match(/session_token=([a-zA-Z0-9_\-]+)/);
  if (match) return match[1];
  const auth = request.headers.get('Authorization') || '';
  if (auth.startsWith('Bearer ')) return auth.substring(7).trim();
  const xToken = request.headers.get('X-Session-Token');
  if (xToken) return xToken.trim();
  return null;
}

// ── CRYPTO & AUTH HELPERS (PBKDF2 SHA-256 for Admin / Shop) ──
function generateSalt() {
  const array = new Uint8Array(16);
  crypto.getRandomValues(array);
  return Array.from(array).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hashPassword(password, salt, iterations = 25000) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveKey"]
  );
  const derived = await crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: enc.encode(salt),
      iterations,
      hash: "SHA-256"
    },
    keyMaterial,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    true,
    ["sign"]
  );
  const exported = await crypto.subtle.exportKey("raw", derived);
  return Array.from(new Uint8Array(exported)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// ── RFC 6238 TOTP (GOOGLE AUTHENTICATOR ENGINE) ──
function base32ToBuf(base32) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(base32).toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0, value = 0, index = 0;
  const output = new Uint8Array(Math.floor((clean.length * 5) / 8));
  for (let i = 0; i < clean.length; i++) {
    const val = alphabet.indexOf(clean[i]);
    if (val === -1) continue;
    value = (value << 5) | val;
    bits += 5;
    if (bits >= 8) {
      output[index++] = (value >>> (bits - 8)) & 255;
      bits -= 8;
    }
  }
  return output;
}

function generateBase32Secret(length = 20) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let str = '';
  for (let i = 0; i < bytes.length; i++) {
    str += alphabet[bytes[i] % 32];
  }
  return str;
}

async function generateTOTPCode(secretBase32, timeStep) {
  const keyBuf = base32ToBuf(secretBase32);
  const key = await crypto.subtle.importKey(
    'raw', keyBuf, { name: 'HMAC', hash: { name: 'SHA-1' } }, false, ['sign']
  );
  const counterBuf = new ArrayBuffer(8);
  const view = new DataView(counterBuf);
  const high = Math.floor(timeStep / 0x100000000);
  const low = timeStep % 0x100000000;
  view.setUint32(0, high, false);
  view.setUint32(4, low, false);

  const signature = await crypto.subtle.sign('HMAC', key, counterBuf);
  const sigBytes = new Uint8Array(signature);
  const offset = sigBytes[sigBytes.length - 1] & 0x0f;
  const binary =
    ((sigBytes[offset] & 0x7f) << 24) |
    ((sigBytes[offset + 1] & 0xff) << 16) |
    ((sigBytes[offset + 2] & 0xff) << 8) |
    (sigBytes[offset + 3] & 0xff);
  const otp = binary % 1000000;
  return otp.toString().padStart(6, '0');
}

async function verifyTOTP(secretBase32, inputOtp, window = 1) {
  if (!secretBase32 || !inputOtp) return false;
  const currentStep = Math.floor(Date.now() / 1000 / 30);
  const cleanInput = String(inputOtp).trim();
  for (let offset = -window; offset <= window; offset++) {
    const code = await generateTOTPCode(secretBase32, currentStep + offset);
    if (code === cleanInput) return true;
  }
  return false;
}

async function getAdminSessionDurationMs(env) {
  try {
    const row = await env.DB.prepare("SELECT value FROM system_settings WHERE key = 'admin_session_hours'").first();
    const hours = row ? parseFloat(row.value) || 4 : 4;
    return hours * 60 * 60 * 1000;
  } catch(e) {
    return 4 * 60 * 60 * 1000;
  }
}

async function sendEmailOtp(email, otp, env) {
  // If RESEND_API_KEY is configured in worker secrets, send live email
  if (env && env.RESEND_API_KEY) {
    try {
      const fromEmail = env.EMAIL_FROM || "Amorelot Security <onboarding@resend.dev>";
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          from: fromEmail,
          to: email,
          subject: "🔐 Amorelot Executive Admin Login OTP",
          html: `
            <div style="font-family:sans-serif; max-width:480px; margin:0 auto; padding:24px; background:#0E1614; color:#FFFFFF; border-radius:12px; border:1px solid #20312B;">
              <h2 style="color:#FFB74D; margin-top:0;">🔐 Amorelot Executive Security</h2>
              <p style="color:#C0D2C8; font-size:15px;">You are logging in to the Amorelot Command Center.</p>
              <p style="color:#C0D2C8; font-size:14px;">Your 6-digit verification code is:</p>
              <div style="background:#14201C; border:1.5px solid #2ECC71; border-radius:8px; padding:16px; text-align:center; margin:20px 0;">
                <span style="font-family:monospace; font-size:32px; font-weight:800; letter-spacing:8px; color:#2ECC71;">${otp}</span>
              </div>
              <p style="color:#8E9F98; font-size:13px;">This code is valid for 5 minutes. Do not share this code with anyone.</p>
            </div>
          `
        })
      });
      if (!res.ok) {
        const errText = await res.text();
        console.error("Resend API failed:", res.status, errText);
        // Fail-safe: if Resend fails, fallback so admin is NEVER locked out
        return { devMode: true, sent: false, error: `Resend error (${res.status})` };
      }
      return { devMode: false, sent: true };
    } catch(e) {
      console.error("sendEmailOtp error:", e);
      return { devMode: true, sent: false, error: e.message };
    }
  }

  // Dev mode fallback: log to console & friendly notice
  console.log(`[AUTH-DEV] Generated Admin OTP for ${email}: ${otp}`);
  return { devMode: true, sent: false };
}

async function verifyAdminAuth(request, env) {
  const authHeader = request.headers.get('Authorization') || '';
  let token = authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : null;
  if (!token) {
    token = request.headers.get('X-Admin-Key') || new URL(request.url).searchParams.get('key');
  }
  if (!token) return null;

  // Master key fallback (emergency access)
  if (token === ADMIN_SECRET_KEY) {
    return { id: 'master', email: 'master@amorelot.com', full_name: 'Founder Master Admin', role: 'founder' };
  }

  // Check in admin_sessions
  try {
    const session = await env.DB.prepare(`
      SELECT s.token, s.expires_at, u.id, u.email, u.full_name, u.role
      FROM admin_sessions s
      JOIN admin_users u ON s.user_id = u.id
      WHERE s.token = ? AND s.expires_at > ?
    `).bind(token, Date.now()).first();

    if (session) {
      return {
        id: session.id,
        email: session.email,
        full_name: session.full_name,
        role: session.role
      };
    }
  } catch(e) {
    console.error("verifyAdminAuth error:", e);
  }
  return null;
}

function isFounder(adminAuth) {
  if (!adminAuth) return false;
  return adminAuth.role === 'founder' || adminAuth.role === 'super_admin';
}

// ── STATELESS ZERO-WRITE MERCHANT AUTHENTICATION ENGINE (HMAC-SHA256) ──
const SHOP_HMAC_SECRET = "amorelot-merchant-secret-key-2026-v1";

async function signShopToken(shopId, expiresAt) {
  const data = `${shopId}:${expiresAt}`;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(SHOP_HMAC_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  const sigHex = Array.from(new Uint8Array(sigBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
  return `shptkn_${shopId}_${expiresAt}_${sigHex}`;
}

async function verifyShopToken(token) {
  if (!token || !token.startsWith("shptkn_")) return null;
  const parts = token.split('_');
  if (parts.length !== 4) return null;
  const shopId = parts[1];
  const expiresAt = Number(parts[2]);
  const sigHex = parts[3];

  if (Date.now() > expiresAt) return null; // expired

  const data = `${shopId}:${expiresAt}`;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(SHOP_HMAC_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const matchBytes = sigHex.match(/.{1,2}/g);
  if (!matchBytes) return null;
  const sigBuf = new Uint8Array(matchBytes.map(byte => parseInt(byte, 16))).buffer;
  const valid = await crypto.subtle.verify("HMAC", key, sigBuf, enc.encode(data));
  if (!valid) return null;
  return { shopId, expiresAt };
}

async function verifyShopAuth(request, env) {
  const authHeader = request.headers.get('Authorization') || '';
  let token = authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : null;
  if (!token) {
    token = request.headers.get('X-Shop-Token');
  }
  if (!token) {
    const cookie = request.headers.get('Cookie') || '';
    const match = cookie.match(/shop_session=([a-zA-Z0-9_\-]+)/);
    if (match) token = match[1];
  }
  if (!token) return null;

  // 1. Check stateless cryptographic token (0 D1 writes, instant memory verification)
  try {
    const verified = await verifyShopToken(token);
    if (verified && verified.shopId) {
      const shop = await env.DB.prepare(`
        SELECT id, name, owner_name, phone, email, address, category, is_active, approval_status
        FROM shops WHERE id = ?
      `).bind(verified.shopId).first();
      if (shop && shop.is_active == 1 && (shop.approval_status === 'approved' || !shop.approval_status)) {
        return { token, expires_at: verified.expiresAt, ...shop };
      }
      return null;
    }
  } catch(e) {}

  // 2. Fallback to legacy database sessions (backward-compatible)
  try {
    const session = await env.DB.prepare(`
      SELECT s.token, s.expires_at, sh.id, sh.name, sh.owner_name, sh.phone, sh.email, sh.address, sh.category, sh.is_active, sh.approval_status
      FROM shop_sessions s
      JOIN shops sh ON s.shop_id = sh.id
      WHERE s.token = ? AND s.expires_at > ?
    `).bind(token, Date.now()).first();

    if (session && session.is_active == 1 && (session.approval_status === 'approved' || !session.approval_status)) {
      return session;
    }
  } catch(e) {
    console.warn("verifyShopAuth error:", e);
  }
  return null;
}

// ── ZERO-D1-WRITE STORE STATUS CONTROLLER (KV / EDGE CACHE) ──
let globalStoreIsOnline = true;

async function getStoreOnlineStatus(env) {
  // 1. Try Workers KV if bound (0 D1 reads, 0 D1 writes)
  if (env && env.STORE_KV) {
    try {
      const val = await env.STORE_KV.get('store_is_online');
      if (val !== null) return val !== '0';
    } catch(e) {}
  }
  // 2. Try Cache API (0 D1 reads, 0 D1 writes across edge isolates)
  try {
    const cache = caches.default;
    const cacheKey = new Request("https://higroces.internal/store-status");
    const cachedRes = await cache.match(cacheKey);
    if (cachedRes) {
      const data = await cachedRes.json();
      if (data && data.is_online !== undefined) {
        globalStoreIsOnline = data.is_online;
        return data.is_online;
      }
    }
  } catch(e) {}
  // 3. In-Memory Isolate State
  if (globalStoreIsOnline !== undefined) {
    return globalStoreIsOnline;
  }
  // 4. Fallback to D1 settings read (read-only fallback, 0 D1 writes)
  try {
    const row = await env.DB.prepare("SELECT value FROM system_settings WHERE key = 'store_is_online'").first();
    return row ? row.value !== '0' : true;
  } catch(e) {
    return true;
  }
}

async function setStoreOnlineStatus(isOnline, env) {
  globalStoreIsOnline = isOnline;

  // 1. If Workers KV is bound: write to KV ONLY (0 D1 writes!)
  if (env && env.STORE_KV) {
    try {
      await env.STORE_KV.put('store_is_online', isOnline ? '1' : '0');
      return { success: true, is_online: isOnline, storage: 'kv', d1_writes: 0 };
    } catch(e) {
      console.warn("STORE_KV write error:", e);
    }
  }

  // 2. If KV not bound, store in edge cache API + in-memory (0 D1 writes!)
  try {
    const cache = caches.default;
    const cacheKey = new Request("https://higroces.internal/store-status");
    const res = new Response(JSON.stringify({ is_online: isOnline, updated_at: Date.now() }), {
      headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=86400" }
    });
    await cache.put(cacheKey, res);
  } catch(e) {}

  return { success: true, is_online: isOnline, storage: 'edge_memory', d1_writes: 0 };
}

// ── HAVERSINE DISTANCE HELPER (KM) ──
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon/2) * Math.sin(dLon/2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  return R * c;
}

// Auto-migration & Schema Initializer
async function ensureAllSchemas(db) {
  try {
    await db.prepare(`CREATE TABLE IF NOT EXISTS system_settings (key TEXT PRIMARY KEY, value TEXT)`).run();
  } catch(e) {}

  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY,
        customer_name TEXT,
        customer_phone TEXT,
        delivery_address TEXT,
        delivery_zone TEXT,
        plan_type TEXT,
        plan_title TEXT,
        price_per_day REAL,
        frequency TEXT,
        status TEXT DEFAULT 'active',
        start_date TEXT,
        delivery_slot TEXT DEFAULT '6:30 AM - 7:30 AM',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `).run();
  } catch(e) {}

  try { await db.prepare("ALTER TABLE orders ADD COLUMN delivery_otp TEXT").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE orders ADD COLUMN order_type TEXT DEFAULT 'instant'").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE orders ADD COLUMN delivery_slot TEXT").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE orders ADD COLUMN cust_lat REAL").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE orders ADD COLUMN cust_lng REAL").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE orders ADD COLUMN shop_id TEXT").run(); } catch(e) {}

  // ── SHOPS / PARTNER HUBS TABLE ──
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS shops (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        owner_name TEXT,
        phone TEXT,
        address TEXT,
        latitude REAL NOT NULL,
        longitude REAL NOT NULL,
        delivery_radius_km REAL DEFAULT 10.0,
        is_active INTEGER DEFAULT 1,
        category TEXT DEFAULT 'all',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `).run();
  } catch(e) {}

  try { await db.prepare("ALTER TABLE shops ADD COLUMN category TEXT DEFAULT 'all'").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE shops ADD COLUMN email TEXT").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE shops ADD COLUMN passcode_hash TEXT").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE shops ADD COLUMN salt TEXT").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE shops ADD COLUMN password_hash TEXT").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE shops ADD COLUMN password_salt TEXT").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE shops ADD COLUMN reset_token TEXT").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE shops ADD COLUMN reset_expires INTEGER").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE shops ADD COLUMN approval_status TEXT DEFAULT 'approved'").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE shops ADD COLUMN fssai_number TEXT").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE shops ADD COLUMN upi_id TEXT").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE shops ADD COLUMN gstin TEXT").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE shops ADD COLUMN storefront_image TEXT").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE shops ADD COLUMN owner_id_proof TEXT").run(); } catch(e) {}

  // Shop Sessions Table (Merchant Login Sessions)
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS shop_sessions (
        token TEXT PRIMARY KEY,
        shop_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `).run();
  } catch(e) {}

  // Purge any old dummy mock shops from the database
  try {
    await db.prepare(`
      DELETE FROM shops 
      WHERE id IN ('shop_primary_hub', 'shop_84917e65') 
         OR name LIKE '%HSR Meat Hub%' 
         OR name LIKE '%Balaji kiranam%'
         OR address LIKE '%Bengaluru%'
    `).run();
  } catch(e) {}

  // Product Inventory Table (Stock, Merchant Custom Pricing & Discounts)
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS product_inventory (
        product_id TEXT PRIMARY KEY,
        is_in_stock INTEGER DEFAULT 1,
        custom_price REAL,
        discount_percent REAL DEFAULT 0,
        discount_price REAL,
        is_discount_active INTEGER DEFAULT 0,
        auto_clearance_enabled INTEGER DEFAULT 0,
        max_clearance_qty INTEGER,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `).run();
  } catch(e) {}

  // Safe schema migrations for existing database
  try { await db.prepare("ALTER TABLE product_inventory ADD COLUMN custom_price REAL").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE product_inventory ADD COLUMN discount_percent REAL DEFAULT 0").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE product_inventory ADD COLUMN discount_price REAL").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE product_inventory ADD COLUMN is_discount_active INTEGER DEFAULT 0").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE product_inventory ADD COLUMN auto_clearance_enabled INTEGER DEFAULT 0").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE product_inventory ADD COLUMN max_clearance_qty INTEGER").run(); } catch(e) {}

  // ── ENTERPRISE ADMIN AUTH TABLES ──
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS admin_users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        full_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        role TEXT DEFAULT 'super_admin',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `).run();
  } catch(e) {}

  try { await db.prepare("ALTER TABLE admin_users ADD COLUMN totp_secret TEXT").run(); } catch(e) {}

  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS admin_otps (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        otp_code TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        attempts INTEGER DEFAULT 0,
        is_used INTEGER DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `).run();
  } catch(e) {}

  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS admin_sessions (
        token TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `).run();
  } catch(e) {}

  // ── CUSTOMER AUTH TABLES (Stateful Session-Based Authentication) ──
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        name TEXT NOT NULL,
        phone TEXT,
        role TEXT DEFAULT 'customer',
        created_at TEXT NOT NULL
      )
    `).run();
  } catch(e) {}

  try { await db.prepare("ALTER TABLE users ADD COLUMN phone TEXT").run(); } catch(e) {}
  try { await db.prepare("ALTER TABLE orders ADD COLUMN user_id TEXT").run(); } catch(e) {}

  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `).run();
  } catch(e) {}

  // Push Notification Device Tokens (FCM + Android APK)
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS user_push_tokens (
        fcm_token TEXT PRIMARY KEY,
        user_id TEXT,
        phone TEXT,
        platform TEXT DEFAULT 'android',
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `).run();
  } catch(e) {}

  // Initialize feature flags & Dark Store defaults
  try {
    await db.prepare("INSERT OR IGNORE INTO system_settings (key, value) VALUES ('feature_fresh_tmrw', '0')").run();
    await db.prepare("INSERT OR IGNORE INTO system_settings (key, value) VALUES ('feature_subscriptions', '0')").run();
    await db.prepare("INSERT OR IGNORE INTO system_settings (key, value) VALUES ('dark_store_name', 'Amorelot Central Hub')").run();
    await db.prepare("INSERT OR IGNORE INTO system_settings (key, value) VALUES ('dark_store_lat', '17.9870')").run();
    await db.prepare("INSERT OR IGNORE INTO system_settings (key, value) VALUES ('dark_store_lng', '79.5359')").run();
    await db.prepare("INSERT OR IGNORE INTO system_settings (key, value) VALUES ('smart_recommendation_mode', 'auto')").run();
  } catch(e) {}
}

let isSchemaInitialized = false;
async function ensureAllSchemasOnce(db) {
  if (isSchemaInitialized || !db) return;
  try {
    await ensureAllSchemas(db);
    isSchemaInitialized = true;
  } catch(e) {
    console.warn("ensureAllSchemas error:", e);
  }
}

let lastExpirySweep = 0;
async function runExpirySweep(db) {
  if (!db) return;
  const now = Date.now();
  if (now - lastExpirySweep < 60000) return; // Run at most once every 60s
  lastExpirySweep = now;
  try {
    await db.prepare(`
      UPDATE orders 
      SET status = 'expired' 
      WHERE (order_type IS NULL OR order_type = 'instant')
      AND (
        (status = 'pending' AND datetime(created_at) < datetime('now', '-30 minutes'))
        OR
        (status IN ('preparing', 'packed', 'accepted') AND datetime(created_at) < datetime('now', '-45 minutes'))
      )
    `).run();
  } catch(e) {
    console.warn("runExpirySweep error:", e);
  }
}

// In-Memory Live Rider Location Telemetry (0 D1 Writes, sub-millisecond edge RAM)
const riderLocationsMap = new Map();

// In-Memory & Edge Cached Butcher Pricing (0 D1 Writes, Unlimited Free Updates)
let inMemoryButcherRates = {
  base_rate_kg: 240, // Base live/dressed chicken rate ₹240/kg
  cuts: {
    breast: { multiplier: 1.15, name: 'Breast Fillet' },
    wing: { multiplier: 1.05, name: 'Wings' },
    thigh: { multiplier: 1.10, name: 'Thighs' },
    drumstick: { multiplier: 1.10, name: 'Drumsticks' },
    leg_whole: { multiplier: 1.10, name: 'Whole Leg' },
    ribs: { multiplier: 0.65, name: 'Ribs / Soup Carcass' },
    neck: { multiplier: 0.55, name: 'Neck' }
  },
  updated_at: new Date().toISOString()
};

// 32 Built-in Indian & Global Culinary Poultry Dishes
const DEFAULT_CULINARY_DISHES = [
  { id: "hyderabadi_biryani", name: "Hyderabadi Dum Biryani", category: "Biryani", emoji: "🍲", parts: ["leg_whole_l", "leg_whole_r", "thigh_l", "thigh_r", "back_lower"], piece_size: "Large Dum Cut (65g - 75g)", skinless: true, boneless: false, grams_per_person: 250, tip: "Juicy bone-in dark meat cut into large pieces so they stay succulent during 45 minutes of dum cooking without drying out." },
  { id: "kolkata_biryani", name: "Lucknowi / Kolkata Biryani", category: "Biryani", emoji: "🍚", parts: ["leg_whole_l", "leg_whole_r", "breast_l"], piece_size: "Extra Large Royal Cut (80g - 90g)", skinless: true, boneless: false, grams_per_person: 250, tip: "Extra large royal cuts with light marbling, cooked gently with aromatics and saffron potatoes." },
  { id: "butter_chicken", name: "Butter Chicken (Murgh Makhani)", category: "Curry / Gravy", emoji: "🥘", parts: ["breast_l", "breast_r"], piece_size: "Bite-Sized Cubes (25g)", skinless: true, boneless: true, grams_per_person: 200, tip: "100% tender white breast meat cut into boneless tikka cubes that soak up rich butter-tomato gravy." },
  { id: "homestyle_curry", name: "Classic Homestyle Chicken Curry", category: "Curry / Gravy", emoji: "🍛", parts: ["thigh_l", "thigh_r", "leg_l", "leg_r", "breast_l", "back_upper"], piece_size: "Medium Curry Cut (40g - 50g)", skinless: true, boneless: false, grams_per_person: 220, tip: "Balanced bone-in mix (dark meat + breast + ribs) providing both meat bites and rich bone marrow flavor in the gravy." },
  { id: "andhra_spicy_curry", name: "Andhra / Telangana Spicy Kodi Kura", category: "Curry / Gravy", emoji: "🌶️", parts: ["thigh_l", "thigh_r", "leg_l", "leg_r", "neck", "back_lower"], piece_size: "Medium Chota Cut (35g - 45g)", skinless: false, boneless: false, grams_per_person: 250, tip: "Bone-in cuts allowing fiery Guntur red chilli masala to cling tightly to every piece." },
  { id: "chettinad_pepper_fry", name: "Chettinad Pepper Chicken Fry", category: "Fry / Dry", emoji: "🍗", parts: ["thigh_l", "thigh_r", "wing_l", "wing_r", "back_lower"], piece_size: "Small Sukka Cut (25g - 30g)", skinless: true, boneless: false, grams_per_person: 200, tip: "Small chota cuts so black pepper, curry leaves, and roasted spices sear fast and coat every surface in the kadai." },
  { id: "chicken_65", name: "Chicken 65 / Chilli Chicken", category: "Starters / Appetizers", emoji: "🔥", parts: ["breast_l", "breast_r", "thigh_l"], piece_size: "Bite-Sized Popcorn Cut (20g - 25g)", skinless: true, boneless: true, grams_per_person: 180, tip: "Boneless bite-sized cuts that crisp up in 4 minutes of hot oil frying with red chili, ginger, and curry leaves." },
  { id: "kerala_roast", name: "Kerala Malabar Chicken Roast", category: "Fry / Dry", emoji: "🥥", parts: ["leg_whole_l", "thigh_l", "thigh_r", "back_lower"], piece_size: "Medium Roast Cut (45g - 50g)", skinless: true, boneless: false, grams_per_person: 220, tip: "Juicy bone-in pieces slow-roasted with caramelized shallots, coconut oil, fennel, and curry leaves." },
  { id: "ghee_roast", name: "Mangalorean Chicken Ghee Roast", category: "Fry / Dry", emoji: "🧈", parts: ["thigh_l", "thigh_r", "leg_l", "leg_r", "wing_l", "wing_r"], piece_size: "Small-to-Medium (35g - 40g)", skinless: true, boneless: false, grams_per_person: 220, tip: "Bone-in dark meat that absorbs fragrant Byadgi chili paste and aromatic pure ghee without turning dry." },
  { id: "kolhapuri_chicken", name: "Kolhapuri Chicken (Spicy Rassa)", category: "Curry / Gravy", emoji: "🌋", parts: ["thigh_l", "thigh_r", "leg_l", "leg_r", "back_upper", "neck"], piece_size: "Medium Curry Cut (40g - 50g)", skinless: true, boneless: false, grams_per_person: 240, tip: "Bone-rich cuts essential for the signature Tambda and Pandhra Rassa broth." },
  { id: "mughlai_korma", name: "Mughlai Chicken Shahi Korma", category: "Curry / Gravy", emoji: "👑", parts: ["breast_l", "breast_r", "thigh_l", "thigh_r"], piece_size: "Medium Tender Cuts (45g)", skinless: true, boneless: false, grams_per_person: 220, tip: "Prime tender cuts that simmer gently in rich cashew, almond, and yogurt velvet gravy." },
  { id: "kadai_chicken", name: "Kadai Chicken (Bell Peppers & Wok)", category: "Curry / Gravy", emoji: "🍳", parts: ["thigh_l", "thigh_r", "breast_l", "breast_r"], piece_size: "Medium Cubes (35g - 40g)", skinless: true, boneless: false, grams_per_person: 220, tip: "Semi-dry wok cuts tossed with freshly ground coriander seeds, dry red chillies, and crunchy capsicum." },
  { id: "chicken_saagwala", name: "Chicken Saagwala (Palak Chicken)", category: "Curry / Gravy", emoji: "🥬", parts: ["breast_l", "breast_r", "thigh_l"], piece_size: "Bite-Sized Boneless Cubes (30g)", skinless: true, boneless: true, grams_per_person: 200, tip: "Lean boneless pieces that stay succulent when simmered in spiced garlic spinach puree." },
  { id: "bbq_tandoori_whole", name: "Charcoal Whole Tandoori / BBQ", category: "BBQ / Grill", emoji: "🍢", parts: ["leg_whole_l", "leg_whole_r", "breast_l", "breast_r", "wing_l", "wing_r"], piece_size: "Whole Bird with Deep Score Slits", skinless: true, boneless: false, grams_per_person: 350, tip: "Whole dressed chicken with deep knife score cuts across breast and thighs for intense smoke and tandoori penetration." },
  { id: "spatchcock_bbq", name: "Spatchcock Butterfly BBQ Chicken", category: "BBQ / Grill", emoji: "🔥", parts: ["leg_whole_l", "leg_whole_r", "breast_l", "breast_r", "wing_l", "wing_r"], piece_size: "Spatchcock (Backbone Removed, Flattened)", skinless: false, boneless: false, grams_per_person: 350, tip: "Pressed flat bird allowing uniform charcoal searing on both sides without burning the breast meat." },
  { id: "pepper_soup_cure", name: "Pepper Chicken Soup / Bone Broth", category: "Soup / Health", emoji: "🥣", parts: ["back_upper", "back_lower", "neck", "wing_l", "wing_r"], piece_size: "Split Bone Cuts", skinless: true, boneless: false, grams_per_person: 250, tip: "High-gelatin, marrow-rich bones and neck pieces that extract maximum immunity-boosting collagen and calcium." },
  { id: "sweet_corn_soup", name: "Sweet Corn Chicken Soup", category: "Soup / Health", emoji: "🌽", parts: ["breast_l"], piece_size: "Fine Shredded / Minced Fillet", skinless: true, boneless: true, grams_per_person: 100, tip: "Lean tender breast poached and shredded into fine ribbons with creamy sweet corn and egg drop." },
  { id: "chicken_shawarma", name: "Chicken Shawarma / Gyro Wraps", category: "Starters / Wraps", emoji: "🌯", parts: ["thigh_l", "thigh_r"], piece_size: "Thin Boneless Steaks (Flattened)", skinless: true, boneless: true, grams_per_person: 200, tip: "100% boneless chicken thighs pounded thin; retains maximum moisture on rotating spit or cast-iron skillet." },
  { id: "popcorn_nuggets", name: "Crispy Popcorn Chicken / Nuggets", category: "Kids Special", emoji: "🍿", parts: ["breast_l", "breast_r"], piece_size: "Mini Bites (15g - 20g)", skinless: true, boneless: true, grams_per_person: 180, tip: "Bite-sized soft breast nuggets coated in seasoned breadcrumbs or panko for kid-friendly crunch." },
  { id: "chicken_keema", name: "Chicken Keema (Minced Meat)", category: "Curry / Gravy", emoji: "🥙", parts: ["breast_l", "thigh_l", "thigh_r"], piece_size: "Coarse Machine Mince", skinless: true, boneless: true, grams_per_person: 200, tip: "70% lean breast + 30% juicy thigh mince; ideal for Keema Pav, samosas, and stuffed parathas." },
  { id: "pan_seared_gym", name: "Pan-Seared Breast (Gym / Diet Meal Prep)", category: "Diet / Gym", emoji: "💪", parts: ["breast_l", "breast_r"], piece_size: "Whole Fillet (Butterfly Cut)", skinless: true, boneless: true, grams_per_person: 250, tip: "Zero fat, 31g protein per 100g. Clean butterfly cuts that cook in 6 minutes on olive oil pan." },
  { id: "kfc_drumsticks", name: "Crispy Fried Drumsticks (KFC Style)", category: "Starters / Appetizers", emoji: "🍗", parts: ["leg_l", "leg_r"], piece_size: "Whole Drumstick with Ankle Knick", skinless: false, boneless: false, grams_per_person: 250, tip: "Bone-in whole drumsticks with skin intact for ultra-crispy batter adhesion and juicy interior." },
  { id: "tangdi_kebab", name: "Tangdi Kebab (Tandoori Drumsticks)", category: "Starters / Appetizers", emoji: "🍢", parts: ["leg_l", "leg_r"], piece_size: "Deep Slit Drumstick", skinless: true, boneless: false, grams_per_person: 250, tip: "Skinless drumsticks with deep score cuts along the bone, marinated in hung curd and tandoori spices." },
  { id: "hot_wings", name: "Hot Buffalo / BBQ Glazed Wings", category: "Starters / Appetizers", emoji: "🪽", parts: ["wing_l", "wing_r"], piece_size: "Split Drumette & Flat (Wingette)", skinless: false, boneless: false, grams_per_person: 250, tip: "Split wing flats and drumettes; skin-on for golden crackling and sauce glazing." },
  { id: "bengali_jhol", name: "Bengali Murghir Jhol (with Potato)", category: "Curry / Gravy", emoji: "🥔", parts: ["thigh_l", "thigh_r", "leg_l", "leg_r", "back_upper"], piece_size: "Medium-Large Bone-In (50g)", skinless: true, boneless: false, grams_per_person: 240, tip: "Light, soupy, golden turmeric gravy with whole fried potatoes and bone-in rustic cuts." },
  { id: "dhaba_style", name: "Punjabi Highway Dhaba Chicken", category: "Curry / Gravy", emoji: "🚚", parts: ["thigh_l", "thigh_r", "leg_l", "leg_r", "breast_l", "back_lower"], piece_size: "Rustic Curry Cut (45g - 50g)", skinless: true, boneless: false, grams_per_person: 240, tip: "Robust bone-in cuts seared in mustard oil with coarse pounded coriander and chunky onion gravy." },
  { id: "chicken_lollipop", name: "Chicken Lollipop (Indo-Chinese)", category: "Starters / Appetizers", emoji: "🍭", parts: ["wing_l", "wing_r"], piece_size: "Frenched Wing Drumette", skinless: true, boneless: false, grams_per_person: 200, tip: "Frenched wing bone where meat is pushed to one end to form a neat handheld lollipop." },
  { id: "offal_pepper_fry", name: "Chicken Liver & Gizzard Pepper Fry", category: "Specialty / Offal", emoji: "🫀", parts: ["neck"], piece_size: "Bite Sized (20g)", skinless: true, boneless: true, grams_per_person: 150, tip: "Iron-rich liver, gizzards, and heart pan-fried with curry leaves, crushed shallots, and black pepper." },
  { id: "sunday_herb_roast", name: "Sunday Whole Herb Butter Roast", category: "BBQ / Grill", emoji: "🌿", parts: ["leg_whole_l", "leg_whole_r", "breast_l", "breast_r", "wing_l", "wing_r"], piece_size: "Whole Trussed Bird", skinless: false, boneless: false, grams_per_person: 350, tip: "Skin-on whole bird with garlic rosemary butter tucked beneath the skin for golden crisp crackling." },
  { id: "malai_kebab", name: "Chicken Malai / Reshmi Kebab", category: "Starters / Appetizers", emoji: "🍶", parts: ["breast_l", "breast_r", "thigh_l"], piece_size: "Bite-Sized Tender Cubes (25g)", skinless: true, boneless: true, grams_per_person: 200, tip: "Silky melt-in-mouth boneless cubes marinated in heavy malai, green cardamom, cheese, and cashew paste." },
  { id: "kundapur_curry", name: "Kundapur / Udupi Koli Saaru", category: "Curry / Gravy", emoji: "🥥", parts: ["thigh_l", "thigh_r", "leg_l", "leg_r", "back_upper", "back_lower"], piece_size: "Medium Curry Cut (40g)", skinless: true, boneless: false, grams_per_person: 230, tip: "Traditional coastal Karnataka curry cooked with freshly ground roasted coconut and Kundapur spices." },
  { id: "chicken_steak", name: "Grilled Chicken Steak with Herbs", category: "Continental / Diet", emoji: "🥩", parts: ["breast_l", "breast_r"], piece_size: "Flattened Breast Steak (220g)", skinless: true, boneless: true, grams_per_person: 220, tip: "Prime boneless breast fillet lightly tenderized and grilled with herb butter and cracked black pepper." }
];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 1. CORS Preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    if (!env.DB && url.pathname.startsWith('/api/')) {
      return new Response(JSON.stringify({ 
        error: "Cloudflare D1 is not bound (env.DB is missing)." 
      }), { status: 500, headers: corsHeaders(request) });
    }

    // Explicit Admin Database Setup / Schema Sync Endpoint
    if (url.pathname === "/api/admin/setup-db" && request.method === "POST") {
      const adminAuth = await verifyAdminAuth(request, env);
      if (!adminAuth && request.headers.get('X-Admin-Key') !== ADMIN_SECRET_KEY) {
        return new Response(JSON.stringify({ error: "Unauthorized: Admin authorization required" }), { status: 401, headers: corsHeaders(request) });
      }
      await ensureAllSchemas(env.DB);
      return new Response(JSON.stringify({ success: true, message: "Database schemas verified and synced successfully." }), { headers: corsHeaders(request) });
    }

    // ═══════════════════════════════════════════════════════════════
    // API: /api/butcher/rates (0 D1 Database Writes — Edge RAM & Cache API)
    // ═══════════════════════════════════════════════════════════════
    if (url.pathname === "/api/butcher/rates") {
      const cache = caches.default;
      const cacheKey = new Request("https://cache.amorelot.local/butcher/rates", { method: 'GET' });

      // GET: Returns current butcher pricing with 0 D1 reads
      if (request.method === "GET") {
        try {
          const cachedRes = await cache.match(cacheKey);
          if (cachedRes) {
            const cachedData = await cachedRes.json();
            return new Response(JSON.stringify(cachedData), {
              headers: { ...corsHeaders(request), "Content-Type": "application/json", "X-Cache-Source": "Edge-Cache" }
            });
          }
        } catch(e) {}
        return new Response(JSON.stringify(inMemoryButcherRates), {
          headers: { ...corsHeaders(request), "Content-Type": "application/json", "X-Cache-Source": "Edge-RAM" }
        });
      }

      // POST: Butcher or Admin updates rates — 0 D1 writes!
      if (request.method === "POST") {
        try {
          const body = await request.json();
          if (body.base_rate_kg) inMemoryButcherRates.base_rate_kg = Number(body.base_rate_kg);
          if (body.cuts && typeof body.cuts === 'object') {
            inMemoryButcherRates.cuts = { ...inMemoryButcherRates.cuts, ...body.cuts };
          }
          inMemoryButcherRates.updated_at = new Date().toISOString();

          // Store in Cloudflare Edge Cache API (unlimited free writes)
          try {
            const cacheResponse = new Response(JSON.stringify(inMemoryButcherRates), {
              headers: {
                "Content-Type": "application/json",
                "Cache-Control": "public, max-age=86400"
              }
            });
            ctx.waitUntil(cache.put(cacheKey, cacheResponse));
          } catch(e) {}

          return new Response(JSON.stringify({
            success: true,
            message: "Rates updated successfully with 0 D1 database writes!",
            rates: inMemoryButcherRates
          }), { headers: corsHeaders(request) });
        } catch(err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 400, headers: corsHeaders(request) });
        }
      }
    }

    // ═══════════════════════════════════════════════════════════════
    // API: /api/culinary/dishes (Admin Extensible Dish Recipes Engine)
    // ═══════════════════════════════════════════════════════════════
    if (url.pathname === "/api/culinary/dishes") {
      // GET: Returns all 32+ culinary dishes (Built-in + Admin custom)
      if (request.method === "GET") {
        try {
          let customDishes = [];
          if (env.DB) {
            const row = await env.DB.prepare("SELECT value FROM system_settings WHERE key = 'custom_culinary_dishes'").first();
            if (row && row.value) {
              try { customDishes = JSON.parse(row.value); } catch(e) {}
            }
          }
          const allDishes = [...DEFAULT_CULINARY_DISHES, ...customDishes];
          return new Response(JSON.stringify({ success: true, dishes: allDishes }), {
            headers: corsHeaders(request)
          });
        } catch(err) {
          return new Response(JSON.stringify({ success: true, dishes: DEFAULT_CULINARY_DISHES }), {
            headers: corsHeaders(request)
          });
        }
      }

      // POST: Admin adds a new custom dish
      if (request.method === "POST") {
        try {
          const adminAuth = await verifyAdminAuth(request, env);
          if (!adminAuth && request.headers.get('X-Admin-Key') !== ADMIN_SECRET_KEY) {
            return new Response(JSON.stringify({ error: "Unauthorized: Admin authorization required" }), { status: 401, headers: corsHeaders(request) });
          }

          const body = await request.json();
          const { name, category, emoji, parts, piece_size, skinless, boneless, grams_per_person, tip } = body;

          if (!name || !parts || !Array.isArray(parts) || parts.length === 0) {
            return new Response(JSON.stringify({ error: "Dish Name and at least one recommended cut are required." }), { status: 400, headers: corsHeaders(request) });
          }

          const newDish = {
            id: 'dish_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
            name: String(name).trim(),
            category: (category || 'Specialty').trim(),
            emoji: emoji || '🍗',
            parts: parts,
            piece_size: (piece_size || 'Medium Cut (40g)').trim(),
            skinless: !!skinless,
            boneless: !!boneless,
            grams_per_person: Number(grams_per_person) || 220,
            tip: (tip || 'Fresh artisan cut for signature cooking.').trim(),
            created_at: new Date().toISOString()
          };

          let customDishes = [];
          const existingRow = await env.DB.prepare("SELECT value FROM system_settings WHERE key = 'custom_culinary_dishes'").first();
          if (existingRow && existingRow.value) {
            try { customDishes = JSON.parse(existingRow.value); } catch(e) {}
          }

          customDishes.push(newDish);

          await env.DB.prepare(`
            INSERT INTO system_settings (key, value) VALUES ('custom_culinary_dishes', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
          `).bind(JSON.stringify(customDishes)).run();

          return new Response(JSON.stringify({
            success: true,
            message: "New dish recipe added successfully!",
            dish: newDish,
            totalDishes: DEFAULT_CULINARY_DISHES.length + customDishes.length
          }), { status: 201, headers: corsHeaders(request) });
        } catch(err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders(request) });
        }
      }
    }

    // ═══════════════════════════════════════════════════════════════
    // API: /api/auth/* (Customer Stateful Session-Based Authentication)
    // ═══════════════════════════════════════════════════════════════

    // 1. REGISTER
    if (url.pathname === "/api/auth/register" && request.method === "POST") {
      try {
        const body = await request.json();
        const name = String(body.name || '').trim();
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        const phone = body.phone ? String(body.phone).trim() : null;

        if (!name || !email || !password) {
          return new Response(JSON.stringify({ error: "Name, email, and password are required." }), { status: 400, headers: corsHeaders(request) });
        }
        if (password.length < 6) {
          return new Response(JSON.stringify({ error: "Password must be at least 6 characters long." }), { status: 400, headers: corsHeaders(request) });
        }

        const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
        if (existing) {
          return new Response(JSON.stringify({ error: "An account with this email already exists." }), { status: 409, headers: corsHeaders(request) });
        }

        const { hash, salt } = await hashCustomerPassword(password);
        const userId = "usr_" + crypto.randomUUID().slice(0, 12);
        const nowIso = new Date().toISOString();

        await env.DB.prepare(`
          INSERT INTO users (id, email, password_hash, salt, name, phone, role, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 'customer', ?)
        `).bind(userId, email, hash, salt, name, phone, nowIso).run();

        // 30 days session
        const sessionToken = crypto.randomUUID();
        const expiresAt = Date.now() + (30 * 24 * 3600 * 1000);

        await env.DB.prepare(`
          INSERT INTO sessions (id, user_id, expires_at, created_at)
          VALUES (?, ?, ?, ?)
        `).bind(sessionToken, userId, expiresAt, nowIso).run();

        const headers = corsHeaders(request);
        headers['Set-Cookie'] = `session_token=${sessionToken}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`;

        return new Response(JSON.stringify({
          success: true,
          authenticated: true,
          session_token: sessionToken,
          user: { id: userId, name, email, phone, role: 'customer' }
        }), { headers });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders(request) });
      }
    }

    // 2. LOGIN
    if (url.pathname === "/api/auth/delete-account" && request.method === "POST") {
      try {
        const body = await request.json();
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        if (!email || !password) {
          return new Response(JSON.stringify({ error: "Email and password are required." }), { status: 400, headers: corsHeaders(request) });
        }
        const user = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
        if (!user) {
          return new Response(JSON.stringify({ error: "Invalid email or password." }), { status: 401, headers: corsHeaders(request) });
        }
        const { hash } = await hashCustomerPassword(password, user.salt, 20000);
        const legacy = hash !== user.password_hash ? await hashCustomerPassword(password, user.salt, 50000) : null;
        if (hash !== user.password_hash && (!legacy || legacy.hash !== user.password_hash)) {
          return new Response(JSON.stringify({ error: "Invalid email or password." }), { status: 401, headers: corsHeaders(request) });
        }
        await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id).run();
        await env.DB.prepare("DELETE FROM user_push_tokens WHERE user_id = ?").bind(user.id).run();
        await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(user.id).run();
        return new Response(JSON.stringify({ success: true }), { headers: corsHeaders(request) });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders(request) });
      }
    }

    if (url.pathname === "/api/auth/login" && request.method === "POST") {
      try {
        const body = await request.json();
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');

        if (!email || !password) {
          return new Response(JSON.stringify({ error: "Email and password are required." }), { status: 400, headers: corsHeaders(request) });
        }

        const user = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
        if (!user) {
          return new Response(JSON.stringify({ error: "Invalid email or password." }), { status: 401, headers: corsHeaders(request) });
        }

        let { hash } = await hashCustomerPassword(password, user.salt, 20000);
        if (hash !== user.password_hash) {
          // Fallback check for legacy 50,000 iteration accounts
          const legacy = await hashCustomerPassword(password, user.salt, 50000);
          if (legacy.hash === user.password_hash) {
            hash = legacy.hash;
            // Transparently upgrade to 20,000 iterations for sub-millisecond future logins
            try {
              const upgraded = await hashCustomerPassword(password, user.salt, 20000);
              await env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(upgraded.hash, user.id).run();
            } catch(e) {}
          } else {
            return new Response(JSON.stringify({ error: "Invalid email or password." }), { status: 401, headers: corsHeaders(request) });
          }
        }

        const sessionToken = crypto.randomUUID();
        const expiresAt = Date.now() + (30 * 24 * 3600 * 1000);
        const nowIso = new Date().toISOString();

        await env.DB.prepare(`
          INSERT INTO sessions (id, user_id, expires_at, created_at)
          VALUES (?, ?, ?, ?)
        `).bind(sessionToken, user.id, expiresAt, nowIso).run();

        const headers = corsHeaders(request);
        headers['Set-Cookie'] = `session_token=${sessionToken}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`;

        return new Response(JSON.stringify({
          success: true,
          authenticated: true,
          session_token: sessionToken,
          user: { id: user.id, name: user.name, email: user.email, phone: user.phone, role: user.role || 'customer' }
        }), { headers });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders(request) });
      }
    }

    // 3. ME (SESSION VERIFICATION)
    if (url.pathname === "/api/auth/me" && request.method === "GET") {
      try {
        const token = getCustomerSessionToken(request);
        if (!token) {
          return new Response(JSON.stringify({ authenticated: false, user: null }), { headers: corsHeaders(request) });
        }

        const now = Date.now();
        const sessionRow = await env.DB.prepare(`
          SELECT s.id as session_id, s.expires_at, u.id as user_id, u.name, u.email, u.phone, u.role
          FROM sessions s
          JOIN users u ON s.user_id = u.id
          WHERE s.id = ? AND s.expires_at > ?
        `).bind(token, now).first();

        if (!sessionRow) {
          return new Response(JSON.stringify({ authenticated: false, user: null }), { headers: corsHeaders(request) });
        }

        return new Response(JSON.stringify({
          authenticated: true,
          user: {
            id: sessionRow.user_id || sessionRow.id,
            name: sessionRow.name,
            email: sessionRow.email,
            phone: sessionRow.phone,
            role: sessionRow.role || 'customer'
          }
        }), { headers: corsHeaders(request) });
      } catch(err) {
        return new Response(JSON.stringify({ authenticated: false, user: null, error: err.message }), { status: 500, headers: corsHeaders(request) });
      }
    }

    // 4. LOGOUT
    if (url.pathname === "/api/auth/logout" && request.method === "POST") {
      try {
        const token = getCustomerSessionToken(request);
        if (token) {
          try {
            await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(token).run();
          } catch(e) {}
        }

        const headers = corsHeaders(request);
        headers['Set-Cookie'] = `session_token=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
        return new Response(JSON.stringify({ success: true, message: "Logged out successfully" }), { headers });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders(request) });
      }
    }

    // ═══════════════════════════════════════════════════════════════
    // API: /api/admin/auth/* (Executive Admin Email + Password + OTP)
    // ═══════════════════════════════════════════════════════════════
    if (url.pathname === "/api/admin/auth/status") {
      try {
        const countRes = await env.DB.prepare("SELECT COUNT(*) as count FROM admin_users").first();
        const count = countRes ? (countRes.count || 0) : 0;
        return new Response(JSON.stringify({ hasAdmin: count > 0, count }), { headers: corsHeaders() });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    if (url.pathname === "/api/admin/auth/setup" && request.method === "POST") {
      try {
        const body = await request.json();
        const { email, password, full_name, setup_key } = body;
        if (!email || !password || !full_name) {
          return new Response(JSON.stringify({ error: "Full Name, email, and password are required." }), { status: 400, headers: corsHeaders() });
        }
        if (setup_key !== ADMIN_SECRET_KEY) {
          return new Response(JSON.stringify({ error: "Invalid master setup key. Emergency master key required to register a Founder Admin." }), { status: 403, headers: corsHeaders() });
        }
        const salt = generateSalt();
        const hash = await hashPassword(password, salt);
        const newId = crypto.randomUUID();
        await env.DB.prepare(`
          INSERT INTO admin_users (id, email, full_name, password_hash, salt, role)
          VALUES (?, ?, ?, ?, ?, 'founder')
        `).bind(newId, email.toLowerCase().trim(), full_name.trim(), hash, salt).run();

        return new Response(JSON.stringify({ success: true, message: "Founder Admin (Founding Titan) account created successfully!" }), { headers: corsHeaders() });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    if (url.pathname === "/api/admin/auth/login-step1" && request.method === "POST") {
      try {
        const body = await request.json();
        const { email, password, method } = body;
        if (!email || !password) {
          return new Response(JSON.stringify({ error: "Email and password are required." }), { status: 400, headers: corsHeaders() });
        }
        const cleanEmail = email.toLowerCase().trim();
        const user = await env.DB.prepare("SELECT * FROM admin_users WHERE email = ?").bind(cleanEmail).first();
        if (!user) {
          return new Response(JSON.stringify({ error: "Invalid email or password." }), { status: 401, headers: corsHeaders() });
        }
        const testHash = await hashPassword(password, user.salt);
        if (testHash !== user.password_hash) {
          return new Response(JSON.stringify({ error: "Invalid email or password." }), { status: 401, headers: corsHeaders() });
        }

        // Mask email: h***@domain.com
        const parts = user.email.split('@');
        const masked = parts[0].length <= 2 ? parts[0] + '***@' + parts[1] : parts[0][0] + '***' + parts[0].slice(-1) + '@' + parts[1];
        const hasTotp = !!(user.totp_secret && user.totp_secret.trim().length > 0);

        // ── METHOD A: GOOGLE AUTHENTICATOR (ZERO EMAILS SENT) ──
        if (method === 'totp') {
          if (!hasTotp) {
            return new Response(JSON.stringify({ error: "Google Authenticator is not linked to this account yet. Please use 'Send Code to Email' to log in." }), { status: 400, headers: corsHeaders() });
          }
          return new Response(JSON.stringify({
            success: true,
            method: 'totp',
            hasTotp: true,
            message: "Enter the 6-digit code from your Google Authenticator app",
            maskedEmail: masked
          }), { headers: corsHeaders() });
        }

        // ── METHOD B: EMAIL OTP (RESEND) ──
        const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
        const otpId = crypto.randomUUID();
        const expiresAt = Date.now() + 5 * 60 * 1000; // 5 mins
        await env.DB.prepare(`
          INSERT INTO admin_otps (id, email, otp_code, expires_at, attempts, is_used)
          VALUES (?, ?, ?, ?, 0, 0)
        `).bind(otpId, user.email, otpCode, expiresAt).run();

        // Send OTP via Resend or log
        const emailResult = await sendEmailOtp(user.email, otpCode, env);

        return new Response(JSON.stringify({
          success: true,
          method: 'email',
          message: `6-digit security code sent to ${masked}`,
          maskedEmail: masked,
          hasTotp,
          devMode: emailResult.devMode,
          debugOtp: emailResult.devMode ? otpCode : undefined,
          emailError: emailResult.error
        }), { headers: corsHeaders() });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    if (url.pathname === "/api/admin/auth/verify-otp" && request.method === "POST") {
      try {
        const body = await request.json();
        const { email, otp } = body;
        if (!email || !otp) {
          return new Response(JSON.stringify({ error: "Email and OTP are required." }), { status: 400, headers: corsHeaders() });
        }
        const cleanEmail = email.toLowerCase().trim();
        const cleanOtp = String(otp).trim();

        const user = await env.DB.prepare("SELECT id, email, full_name, role, totp_secret FROM admin_users WHERE email = ?").bind(cleanEmail).first();
        if (!user) {
          return new Response(JSON.stringify({ error: "Administrator account not found." }), { status: 404, headers: corsHeaders() });
        }

        let authPassed = false;
        let authMethod = 'email_otp';

        // 1. Check Google Authenticator (TOTP) if enabled for this user
        if (user.totp_secret && user.totp_secret.trim().length > 0) {
          const isTotp = await verifyTOTP(user.totp_secret, cleanOtp);
          if (isTotp) {
            authPassed = true;
            authMethod = 'totp';
          }
        }

        // 2. If TOTP didn't pass, verify Email OTP from admin_otps
        if (!authPassed) {
          const record = await env.DB.prepare(`
            SELECT * FROM admin_otps WHERE email = ? AND is_used = 0 ORDER BY created_at DESC LIMIT 1
          `).bind(cleanEmail).first();

          if (record) {
            if (Date.now() <= record.expires_at && record.attempts < 3) {
              if (record.otp_code === cleanOtp) {
                authPassed = true;
                authMethod = 'email_otp';
                await env.DB.prepare("UPDATE admin_otps SET is_used = 1 WHERE id = ?").bind(record.id).run();
              } else {
                await env.DB.prepare("UPDATE admin_otps SET attempts = attempts + 1 WHERE id = ?").bind(record.id).run();
              }
            }
          }
        }

        if (!authPassed) {
          return new Response(JSON.stringify({ error: "Invalid code. Please check your Google Authenticator app or email." }), { status: 400, headers: corsHeaders() });
        }

        // Session creation with configurable session duration
        const durationMs = await getAdminSessionDurationMs(env);
        const token = crypto.randomUUID() + "-" + crypto.randomUUID();
        const expiresAt = Date.now() + durationMs;

        await env.DB.prepare(`
          INSERT INTO admin_sessions (token, user_id, expires_at)
          VALUES (?, ?, ?)
        `).bind(token, user.id, expiresAt).run();

        return new Response(JSON.stringify({
          success: true,
          token,
          authMethod,
          user: {
            id: user.id,
            email: user.email,
            full_name: user.full_name,
            role: user.role
          }
        }), { headers: corsHeaders() });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    if (url.pathname === "/api/admin/auth/logout" && request.method === "POST") {
      try {
        const authHeader = request.headers.get('Authorization') || '';
        const token = authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : request.headers.get('X-Admin-Key');
        if (token) {
          await env.DB.prepare("DELETE FROM admin_sessions WHERE token = ?").bind(token).run();
        }
        return new Response(JSON.stringify({ success: true }), { headers: corsHeaders() });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    if (url.pathname === "/api/admin/auth/verify-session") {
      try {
        const adminAuth = await verifyAdminAuth(request, env);
        if (!adminAuth) {
          return new Response(JSON.stringify({ valid: false }), { status: 401, headers: corsHeaders() });
        }
        return new Response(JSON.stringify({ valid: true, user: adminAuth }), { headers: corsHeaders() });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    // Console Lock Screen Unlock (Password Verification on Refresh)
    if (url.pathname === "/api/admin/auth/unlock" && request.method === "POST") {
      try {
        const adminAuth = await verifyAdminAuth(request, env);
        if (!adminAuth) {
          return new Response(JSON.stringify({ error: "Session expired or invalid. Please sign in again." }), { status: 401, headers: corsHeaders() });
        }
        const body = await request.json();
        const { password } = body;
        if (!password) {
          return new Response(JSON.stringify({ error: "Password is required to unlock." }), { status: 400, headers: corsHeaders() });
        }
        if (adminAuth.id === 'master') {
          if (password === ADMIN_SECRET_KEY) {
            return new Response(JSON.stringify({ success: true, user: adminAuth }), { headers: corsHeaders() });
          }
          return new Response(JSON.stringify({ error: "Incorrect password." }), { status: 401, headers: corsHeaders() });
        }
        const user = await env.DB.prepare("SELECT * FROM admin_users WHERE id = ?").bind(adminAuth.id).first();
        if (!user) {
          return new Response(JSON.stringify({ error: "Admin user not found." }), { status: 404, headers: corsHeaders() });
        }
        const testHash = await hashPassword(password, user.salt);
        if (testHash !== user.password_hash) {
          return new Response(JSON.stringify({ error: "Incorrect password." }), { status: 401, headers: corsHeaders() });
        }
        return new Response(JSON.stringify({ success: true, user: adminAuth }), { headers: corsHeaders() });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    // ── GOOGLE AUTHENTICATOR (TOTP) SETUP & MANAGEMENT ──
    if (url.pathname === "/api/admin/auth/totp/setup" && request.method === "POST") {
      try {
        const adminAuth = await verifyAdminAuth(request, env);
        if (!adminAuth) {
          return new Response(JSON.stringify({ error: "Unauthorized: Admin session required." }), { status: 401, headers: corsHeaders() });
        }
        const secret = generateBase32Secret(20);
        const issuer = "Amorelot";
        const label = `${issuer}:${adminAuth.email}`;
        const otpauth_url = `otpauth://totp/${encodeURIComponent(label)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&digits=6&period=30`;
        return new Response(JSON.stringify({ success: true, secret, otpauth_url, email: adminAuth.email }), { headers: corsHeaders() });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    if (url.pathname === "/api/admin/auth/totp/verify-setup" && request.method === "POST") {
      try {
        const adminAuth = await verifyAdminAuth(request, env);
        if (!adminAuth) {
          return new Response(JSON.stringify({ error: "Unauthorized: Admin session required." }), { status: 401, headers: corsHeaders() });
        }
        const body = await request.json();
        const { secret, code } = body;
        if (!secret || !code) {
          return new Response(JSON.stringify({ error: "Secret and 6-digit confirmation code are required." }), { status: 400, headers: corsHeaders() });
        }
        const isValid = await verifyTOTP(secret, code);
        if (!isValid) {
          return new Response(JSON.stringify({ error: "Incorrect 6-digit code. Please verify the time on your phone and try again." }), { status: 400, headers: corsHeaders() });
        }
        await env.DB.prepare("UPDATE admin_users SET totp_secret = ? WHERE id = ?").bind(secret, adminAuth.id).run();
        return new Response(JSON.stringify({ success: true, message: "Google Authenticator 2FA activated successfully!" }), { headers: corsHeaders() });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    if (url.pathname === "/api/admin/auth/totp/reset" && request.method === "POST") {
      try {
        const adminAuth = await verifyAdminAuth(request, env);
        if (!adminAuth) {
          return new Response(JSON.stringify({ error: "Unauthorized: Admin session required." }), { status: 401, headers: corsHeaders() });
        }
        const body = await request.json();
        const targetId = body.target_id || adminAuth.id;
        if (targetId !== adminAuth.id && !isFounder(adminAuth)) {
          return new Response(JSON.stringify({ error: "Permission denied: Only Founder Admins can reset 2FA for team members." }), { status: 403, headers: corsHeaders() });
        }
        await env.DB.prepare("UPDATE admin_users SET totp_secret = NULL WHERE id = ?").bind(targetId).run();
        return new Response(JSON.stringify({ success: true, message: "Authenticator 2FA has been reset." }), { headers: corsHeaders() });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    // ── TEAM & MULTI-ADMIN MANAGEMENT ──
    if (url.pathname === "/api/admin/team") {
      const adminAuth = await verifyAdminAuth(request, env);
      if (!adminAuth) {
        return new Response(JSON.stringify({ error: "Unauthorized: Admin session required." }), { status: 401, headers: corsHeaders() });
      }

      if (!isFounder(adminAuth)) {
        return new Response(JSON.stringify({ error: "Access denied: Only Founder Admins can view or manage executive team members." }), { status: 403, headers: corsHeaders() });
      }

      if (request.method === "GET") {
        try {
          const rows = await env.DB.prepare("SELECT id, email, full_name, role, (totp_secret IS NOT NULL AND length(totp_secret) > 0) AS has_totp, created_at FROM admin_users ORDER BY created_at DESC").all();
          return new Response(JSON.stringify({ admins: rows.results || [] }), { headers: corsHeaders() });
        } catch(err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
        }
      }

      if (request.method === "POST") {
        try {
          const body = await request.json();
          const { email, password, full_name, role } = body;
          if (!email || !password || !full_name) {
            return new Response(JSON.stringify({ error: "Name, email, and initial password are required." }), { status: 400, headers: corsHeaders() });
          }
          const cleanEmail = email.toLowerCase().trim();
          const salt = generateSalt();
          const hash = await hashPassword(password, salt);
          const newId = crypto.randomUUID();
          await env.DB.prepare(`
            INSERT INTO admin_users (id, email, full_name, password_hash, salt, role)
            VALUES (?, ?, ?, ?, ?, ?)
          `).bind(newId, cleanEmail, full_name.trim(), hash, salt, role || 'ops_admin').run();

          return new Response(JSON.stringify({ success: true, id: newId }), { headers: corsHeaders() });
        } catch(err) {
          return new Response(JSON.stringify({ error: "An admin with this email already exists." }), { status: 409, headers: corsHeaders() });
        }
      }

      if (request.method === "DELETE") {
        try {
          const targetId = url.searchParams.get('id');
          if (targetId === adminAuth.id) {
            return new Response(JSON.stringify({ error: "You cannot delete your own admin account." }), { status: 400, headers: corsHeaders() });
          }
          await env.DB.prepare("DELETE FROM admin_sessions WHERE user_id = ?").bind(targetId).run();
          await env.DB.prepare("DELETE FROM admin_users WHERE id = ?").bind(targetId).run();
          return new Response(JSON.stringify({ success: true }), { headers: corsHeaders() });
        } catch(err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
        }
      }
    }

    // ═══════════════════════════════════════════════════════════════
    // API: /api/store/status (Online / Offline Toggle for Butcher/Shop)
    // ═══════════════════════════════════════════════════════════════
    if (url.pathname === "/api/store/status") {
      if (request.method === "GET") {
        const isOnline = await getStoreOnlineStatus(env);
        return new Response(JSON.stringify({ is_online: isOnline, d1_writes: 0 }), { headers: corsHeaders() });
      }

      if (request.method === "POST") {
        try {
          const body = await request.json();
          const isOnline = body.is_online === true || body.is_online === 1 || body.is_online === '1';
          const result = await setStoreOnlineStatus(isOnline, env);
          return new Response(JSON.stringify(result), { headers: corsHeaders() });
        } catch(err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
        }
      }
    }

    // ═══════════════════════════════════════════════════════════════
    // API: /api/settings (Feature Flags & Dark Store Hub Coordinates)
    // ═══════════════════════════════════════════════════════════════
    if (url.pathname === "/api/settings") {
      // GET: Public settings (Customer & Rider apps read these)
      if (request.method === "GET") {
        try {
          const rows = await env.DB.prepare("SELECT * FROM system_settings").all();
          const isOnline = await getStoreOnlineStatus(env);
          const settings = {
            feature_fresh_tmrw: false,
            feature_subscriptions: false,
            feature_vending_machine: true,
            feature_vending_hygiene_box: true,
            store_is_online: isOnline,
            admin_session_hours: 4,
            dark_store_name: "Amorelot Central Hub",
            dark_store_lat: "17.9870",
            dark_store_lng: "79.5359",
            smart_recommendation_mode: "auto",
            latest_apk_version: 3,
            latest_apk_name: "1.0.2",
            apk_download_url: "https://github.com/Hemanthporeddy8/Higroces/releases/latest/download/Amorelot.apk"
          };
          (rows.results || []).forEach(r => {
            if (r.key === 'feature_fresh_tmrw') settings.feature_fresh_tmrw = r.value === '1';
            if (r.key === 'feature_subscriptions') settings.feature_subscriptions = r.value === '1';
            if (r.key === 'feature_vending_machine') settings.feature_vending_machine = r.value === '1';
            if (r.key === 'feature_vending_hygiene_box') settings.feature_vending_hygiene_box = r.value === '1';
            if (r.key === 'admin_session_hours') settings.admin_session_hours = parseFloat(r.value) || 4;
            if (r.key === 'dark_store_name' && r.value) settings.dark_store_name = r.value;
            if (r.key === 'dark_store_lat' && r.value) settings.dark_store_lat = r.value;
            if (r.key === 'dark_store_lng' && r.value) settings.dark_store_lng = r.value;
            if (r.key === 'smart_recommendation_mode' && r.value) settings.smart_recommendation_mode = r.value;
          });
          return new Response(JSON.stringify(settings), { headers: corsHeaders() });
        } catch(err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
        }
      }

      // POST: Admin updates settings (Feature flags & Dark Store GPS)
      if (request.method === "POST") {
        try {
          const adminAuth = await verifyAdminAuth(request, env);
          if (!adminAuth || !isFounder(adminAuth)) {
            return new Response(JSON.stringify({ error: "Access denied: Only Founder Admins can modify global settings and dark store GPS coordinates." }), { status: 403, headers: corsHeaders() });
          }
          const body = await request.json();
          if (body.store_is_online !== undefined) {
            await setStoreOnlineStatus(body.store_is_online === true || body.store_is_online === 1, env);
          }
          if (body.admin_session_hours !== undefined) {
            await env.DB.prepare("INSERT INTO system_settings (key, value) VALUES ('admin_session_hours', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
              .bind(String(body.admin_session_hours)).run();
          }
          if (body.feature_fresh_tmrw !== undefined) {
            await env.DB.prepare("INSERT INTO system_settings (key, value) VALUES ('feature_fresh_tmrw', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
              .bind(body.feature_fresh_tmrw ? '1' : '0').run();
          }
          if (body.feature_subscriptions !== undefined) {
            await env.DB.prepare("INSERT INTO system_settings (key, value) VALUES ('feature_subscriptions', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
              .bind(body.feature_subscriptions ? '1' : '0').run();
          }
          if (body.feature_vending_machine !== undefined) {
            await env.DB.prepare("INSERT INTO system_settings (key, value) VALUES ('feature_vending_machine', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
              .bind(body.feature_vending_machine ? '1' : '0').run();
          }
          if (body.feature_vending_hygiene_box !== undefined) {
            await env.DB.prepare("INSERT INTO system_settings (key, value) VALUES ('feature_vending_hygiene_box', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
              .bind(body.feature_vending_hygiene_box ? '1' : '0').run();
          }
          if (body.dark_store_name !== undefined) {
            await env.DB.prepare("INSERT INTO system_settings (key, value) VALUES ('dark_store_name', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
              .bind(String(body.dark_store_name)).run();
          }
          if (body.dark_store_lat !== undefined) {
            await env.DB.prepare("INSERT INTO system_settings (key, value) VALUES ('dark_store_lat', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
              .bind(String(body.dark_store_lat)).run();
          }
          if (body.dark_store_lng !== undefined) {
            await env.DB.prepare("INSERT INTO system_settings (key, value) VALUES ('dark_store_lng', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
              .bind(String(body.dark_store_lng)).run();
          }
          if (body.smart_recommendation_mode !== undefined) {
            await env.DB.prepare("INSERT INTO system_settings (key, value) VALUES ('smart_recommendation_mode', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
              .bind(String(body.smart_recommendation_mode)).run();
          }
          return new Response(JSON.stringify({ success: true, settings: body }), { headers: corsHeaders() });
        } catch(err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
        }
      }
    }

    // ═══════════════════════════════════════════════════════════════
    // API: /api/notifications/feed (Edge-Cached Offer Feed — 0 D1 Reads)
    // ═══════════════════════════════════════════════════════════════
    if (url.pathname === "/api/notifications/feed" && request.method === "GET") {
      try {
        const cache = caches.default;
        const feedCacheKey = new Request("https://cache.amorelot.local/notifications/feed", { method: "GET" });
        const cached = await cache.match(feedCacheKey);
        if (cached) {
          return new Response(cached.body, {
            headers: { ...corsHeaders(), "Cache-Control": "public, max-age=60" }
          });
        }
        const row = await env.DB.prepare("SELECT value FROM system_settings WHERE key = 'latest_offer_json'").first();
        const latest_offer = row && row.value ? JSON.parse(row.value) : null;
        const payload = JSON.stringify({ latest_offer, updated_at: new Date().toISOString() });
        await cache.put(feedCacheKey, new Response(payload, {
          headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" }
        }));
        return new Response(payload, { headers: { ...corsHeaders(), "Cache-Control": "public, max-age=60" } });
      } catch (err) {
        return new Response(JSON.stringify({ latest_offer: null, error: err.message }), { headers: corsHeaders() });
      }
    }

    // ═══════════════════════════════════════════════════════════════
    // API: /api/notifications/token (Register APK FCM Token)
    // ═══════════════════════════════════════════════════════════════
    if (url.pathname === "/api/notifications/token" && request.method === "POST") {
      try {
        const body = await request.json();
        const token = (body.fcm_token || "").trim();
        if (!token) {
          return new Response(JSON.stringify({ error: "Missing fcm_token" }), { status: 400, headers: corsHeaders() });
        }
        await env.DB.prepare(`
          INSERT INTO user_push_tokens (fcm_token, user_id, phone, platform, updated_at)
          VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
          ON CONFLICT(fcm_token) DO UPDATE SET
            user_id = COALESCE(excluded.user_id, user_push_tokens.user_id),
            phone = COALESCE(excluded.phone, user_push_tokens.phone),
            updated_at = CURRENT_TIMESTAMP
        `).bind(token, body.user_id || null, body.phone || null, body.platform || "android").run();
        return new Response(JSON.stringify({ success: true }), { headers: corsHeaders() });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    // ═══════════════════════════════════════════════════════════════
    // API: /api/admin/notifications/broadcast (Admin Push + Edge Feed)
    // ═══════════════════════════════════════════════════════════════
    if (url.pathname === "/api/admin/notifications/broadcast" && request.method === "POST") {
      try {
        const adminAuth = await verifyAdminAuth(request, env);
        if (!adminAuth || !isFounder(adminAuth)) {
          return new Response(JSON.stringify({ error: "Access denied: Founder Admin required." }), { status: 403, headers: corsHeaders() });
        }
        const body = await request.json();
        const title = (body.title || "").trim();
        const message = (body.body || "").trim();
        const targetUrl = (body.url || "index.html").trim();
        if (!title || !message) {
          return new Response(JSON.stringify({ error: "Title and message are required." }), { status: 400, headers: corsHeaders() });
        }
        const offerObj = {
          id: "offer_" + Date.now(),
          title,
          body: message,
          url: targetUrl,
          created_at: new Date().toISOString()
        };
        await env.DB.prepare("INSERT INTO system_settings (key, value) VALUES ('latest_offer_json', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
          .bind(JSON.stringify(offerObj)).run();

        // Refresh Edge Cache immediately so WorkManager devices pick it up with 0 D1 reads
        const cache = caches.default;
        const feedCacheKey = new Request("https://cache.amorelot.local/notifications/feed", { method: "GET" });
        const payload = JSON.stringify({ latest_offer: offerObj, updated_at: offerObj.created_at });
        await cache.put(feedCacheKey, new Response(payload, {
          headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" }
        }));

        // Optional FCM Push if FCM_SERVER_KEY is configured in Worker Secrets
        let fcmSent = 0;
        if (env.FCM_SERVER_KEY) {
          const tokensRes = await env.DB.prepare("SELECT fcm_token FROM user_push_tokens LIMIT 500").all();
          const tokens = (tokensRes.results || []).map(r => r.fcm_token).filter(Boolean);
          if (tokens.length > 0) {
            const fcmRes = await fetch("https://fcm.googleapis.com/fcm/send", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Authorization": "key=" + env.FCM_SERVER_KEY
              },
              body: JSON.stringify({
                registration_ids: tokens,
                priority: "high",
                notification: { title, body: message },
                data: { id: offerObj.id, title, body: message, url: targetUrl }
              })
            });
            if (fcmRes.ok) fcmSent = tokens.length;
          }
        }
        return new Response(JSON.stringify({ success: true, offer: offerObj, fcm_sent: fcmSent }), { headers: corsHeaders() });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    // ═══════════════════════════════════════════════════════════════
    // API: /api/inventory (Real-time Stock, Price & Discount Management)
    // ═══════════════════════════════════════════════════════════════
    if (url.pathname === "/api/inventory") {
      // GET: Returns map of { [productId]: boolean } AND rich items object
      if (request.method === "GET") {
        try {
          const rows = await env.DB.prepare(`
            SELECT product_id, is_in_stock, custom_price, discount_percent, discount_price, is_discount_active, auto_clearance_enabled, max_clearance_qty 
            FROM product_inventory
          `).all();
          const inventory = {};
          const items = {};
          (rows.results || []).forEach(r => {
            inventory[r.product_id] = r.is_in_stock === 1;
            items[r.product_id] = {
              product_id: r.product_id,
              is_in_stock: r.is_in_stock === 1,
              custom_price: (r.custom_price !== null && r.custom_price !== undefined) ? Number(r.custom_price) : null,
              discount_percent: Number(r.discount_percent || 0),
              discount_price: (r.discount_price !== null && r.discount_price !== undefined) ? Number(r.discount_price) : null,
              is_discount_active: r.is_discount_active === 1,
              auto_clearance_enabled: r.auto_clearance_enabled === 1,
              max_clearance_qty: r.max_clearance_qty ? Number(r.max_clearance_qty) : null
            };
          });
          return new Response(JSON.stringify({ inventory, items }), { headers: corsHeaders() });
        } catch(err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
        }
      }

      // POST: Shopkeeper or Admin updates item stock, retail price & discounts
      if (request.method === "POST") {
        try {
          const body = await request.json();
          const { product_id, is_in_stock, custom_price, discount_percent, discount_price, is_discount_active, auto_clearance_enabled, max_clearance_qty } = body;
          if (!product_id) {
            return new Response(JSON.stringify({ error: "product_id is required" }), { status: 400, headers: corsHeaders() });
          }

          // Fetch current row if present to retain unedited values
          const existing = await env.DB.prepare("SELECT * FROM product_inventory WHERE product_id = ?").bind(product_id).first();

          const stockVal = is_in_stock !== undefined 
            ? ((is_in_stock === false || is_in_stock === 0 || is_in_stock === '0') ? 0 : 1)
            : (existing ? existing.is_in_stock : 1);

          const priceVal = custom_price !== undefined 
            ? (custom_price !== null && custom_price !== '' ? Number(custom_price) : null) 
            : (existing ? existing.custom_price : null);

          const discPctVal = discount_percent !== undefined 
            ? Number(discount_percent || 0) 
            : (existing ? existing.discount_percent : 0);

          const discPriceVal = discount_price !== undefined 
            ? (discount_price !== null && discount_price !== '' ? Number(discount_price) : null) 
            : (existing ? existing.discount_price : null);

          const isDiscActiveVal = is_discount_active !== undefined 
            ? (is_discount_active ? 1 : 0) 
            : (existing ? existing.is_discount_active : 0);

          const autoClearanceVal = auto_clearance_enabled !== undefined 
            ? (auto_clearance_enabled ? 1 : 0) 
            : (existing ? existing.auto_clearance_enabled : 0);

          const maxQtyVal = max_clearance_qty !== undefined 
            ? (max_clearance_qty ? Number(max_clearance_qty) : null) 
            : (existing ? existing.max_clearance_qty : null);

          // In-Engine Dirty Checking: If values are identical to current DB, skip D1 write completely!
          if (existing &&
              existing.is_in_stock === stockVal &&
              Number(existing.custom_price || 0) === Number(priceVal || 0) &&
              Number(existing.discount_percent || 0) === Number(discPctVal || 0) &&
              Number(existing.discount_price || 0) === Number(discPriceVal || 0) &&
              existing.is_discount_active === isDiscActiveVal &&
              existing.auto_clearance_enabled === autoClearanceVal) {
            return new Response(JSON.stringify({ 
              success: true, 
              product_id, 
              unchanged: true,
              d1_writes: 0
            }), { headers: corsHeaders() });
          }

          await env.DB.prepare(`
            INSERT INTO product_inventory (product_id, is_in_stock, custom_price, discount_percent, discount_price, is_discount_active, auto_clearance_enabled, max_clearance_qty, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
            ON CONFLICT(product_id) DO UPDATE SET 
              is_in_stock = excluded.is_in_stock,
              custom_price = excluded.custom_price,
              discount_percent = excluded.discount_percent,
              discount_price = excluded.discount_price,
              is_discount_active = excluded.is_discount_active,
              auto_clearance_enabled = excluded.auto_clearance_enabled,
              max_clearance_qty = excluded.max_clearance_qty,
              updated_at = datetime('now')
          `).bind(product_id, stockVal, priceVal, discPctVal, discPriceVal, isDiscActiveVal, autoClearanceVal, maxQtyVal).run();

          return new Response(JSON.stringify({ 
            success: true, 
            product_id, 
            is_in_stock: stockVal === 1,
            custom_price: priceVal,
            discount_percent: discPctVal,
            discount_price: discPriceVal,
            is_discount_active: isDiscActiveVal === 1,
            auto_clearance_enabled: autoClearanceVal === 1,
            max_clearance_qty: maxQtyVal,
            d1_writes: 1
          }), { headers: corsHeaders() });
        } catch(err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
        }
      }
    }

    // ═══════════════════════════════════════════════════════════════
    // API: /api/inventory/batch (1 Atomic D1 Transaction for Unlimited Changes)
    // ═══════════════════════════════════════════════════════════════
    if (url.pathname === "/api/inventory/batch" && request.method === "POST") {
      try {
        const body = await request.json();
        const items = body.items || [];
        if (!Array.isArray(items) || items.length === 0) {
          return new Response(JSON.stringify({ error: "items array is required" }), { status: 400, headers: corsHeaders() });
        }

        const existingRows = await env.DB.prepare("SELECT * FROM product_inventory").all();
        const existingMap = {};
        (existingRows.results || []).forEach(r => { existingMap[r.product_id] = r; });

        const statements = [];
        let skippedUnchanged = 0;

        for (const it of items) {
          const { product_id, is_in_stock, custom_price, discount_percent, discount_price, is_discount_active, auto_clearance_enabled, max_clearance_qty } = it;
          if (!product_id) continue;

          const existing = existingMap[product_id];

          const stockVal = is_in_stock !== undefined 
            ? ((is_in_stock === false || is_in_stock === 0 || is_in_stock === '0') ? 0 : 1)
            : (existing ? existing.is_in_stock : 1);

          const priceVal = custom_price !== undefined 
            ? (custom_price !== null && custom_price !== '' ? Number(custom_price) : null) 
            : (existing ? existing.custom_price : null);

          const discPctVal = discount_percent !== undefined 
            ? Number(discount_percent || 0) 
            : (existing ? existing.discount_percent : 0);

          const discPriceVal = discount_price !== undefined 
            ? (discount_price !== null && discount_price !== '' ? Number(discount_price) : null) 
            : (existing ? existing.discount_price : null);

          const isDiscActiveVal = is_discount_active !== undefined 
            ? (is_discount_active ? 1 : 0) 
            : (existing ? existing.is_discount_active : 0);

          const autoClearanceVal = auto_clearance_enabled !== undefined 
            ? (auto_clearance_enabled ? 1 : 0) 
            : (existing ? existing.auto_clearance_enabled : 0);

          const maxQtyVal = max_clearance_qty !== undefined 
            ? (max_clearance_qty ? Number(max_clearance_qty) : null) 
            : (existing ? existing.max_clearance_qty : null);

          if (existing &&
              existing.is_in_stock === stockVal &&
              Number(existing.custom_price || 0) === Number(priceVal || 0) &&
              Number(existing.discount_percent || 0) === Number(discPctVal || 0) &&
              Number(existing.discount_price || 0) === Number(discPriceVal || 0) &&
              existing.is_discount_active === isDiscActiveVal &&
              existing.auto_clearance_enabled === autoClearanceVal) {
            skippedUnchanged++;
            continue;
          }

          statements.push(env.DB.prepare(`
            INSERT INTO product_inventory (product_id, is_in_stock, custom_price, discount_percent, discount_price, is_discount_active, auto_clearance_enabled, max_clearance_qty, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
            ON CONFLICT(product_id) DO UPDATE SET 
              is_in_stock = excluded.is_in_stock,
              custom_price = excluded.custom_price,
              discount_percent = excluded.discount_percent,
              discount_price = excluded.discount_price,
              is_discount_active = excluded.is_discount_active,
              auto_clearance_enabled = excluded.auto_clearance_enabled,
              max_clearance_qty = excluded.max_clearance_qty,
              updated_at = datetime('now')
          `).bind(product_id, stockVal, priceVal, discPctVal, discPriceVal, isDiscActiveVal, autoClearanceVal, maxQtyVal));
        }

        if (statements.length > 0) {
          await env.DB.batch(statements);
        }

        return new Response(JSON.stringify({ 
          success: true, 
          committedItems: statements.length, 
          skippedUnchanged,
          d1_transactions: statements.length > 0 ? 1 : 0
        }), { headers: corsHeaders() });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    // ═══════════════════════════════════════════════════════════════
    // API: /api/shops (Partner Shops & Dark Store Hubs)
    // ═══════════════════════════════════════════════════════════════
    if (url.pathname === "/api/shops") {
      // GET: List all shops (Optionally with aggregated orders & revenue metrics, or pending applications)
      if (request.method === "GET") {
        try {
          const withPending = url.searchParams.get('pending') === 'true';
          if (withPending) {
            const adminAuth = await verifyAdminAuth(request, env);
            if (!adminAuth) {
              return new Response(JSON.stringify({ error: "Unauthorized: Admin session required" }), { status: 401, headers: corsHeaders() });
            }
            const res = await env.DB.prepare("SELECT * FROM shops WHERE approval_status = 'pending' ORDER BY datetime(created_at) DESC").all();
            return new Response(JSON.stringify({ 
              shops: res.results || [], 
              pendingShops: res.results || [],
              count: (res.results || []).length
            }), { headers: corsHeaders() });
          }

          const withReports = url.searchParams.get('reports') === 'true';
          if (withReports) {
            const adminAuth = await verifyAdminAuth(request, env);
            if (!adminAuth) {
              return new Response(JSON.stringify({ error: "Unauthorized: Admin session required" }), { status: 401, headers: corsHeaders() });
            }
            const res = await env.DB.prepare(`
              SELECT 
                s.id, s.name, s.owner_name, s.phone, s.email, s.address, s.latitude, s.longitude,
                s.delivery_radius_km, s.is_active, s.category, s.approval_status, s.created_at,
                COUNT(o.id) as total_orders,
                COALESCE(SUM(CASE WHEN o.status != 'cancelled' AND o.status != 'expired' THEN o.total_price ELSE 0 END), 0) as total_revenue,
                COUNT(CASE WHEN o.status = 'pending' OR o.status = 'preparing' OR o.status = 'packed' THEN 1 END) as active_orders,
                COUNT(CASE WHEN o.status = 'delivered' THEN 1 END) as delivered_orders
              FROM shops s
              LEFT JOIN orders o ON o.shop_id = s.id
              WHERE s.approval_status != 'pending' OR s.approval_status IS NULL
              GROUP BY s.id
              ORDER BY s.created_at DESC
            `).all();

            const pendingCountRow = await env.DB.prepare("SELECT COUNT(*) as count FROM shops WHERE approval_status = 'pending'").first();

            return new Response(JSON.stringify({ 
              shops: res.results || [],
              pendingCount: pendingCountRow ? pendingCountRow.count : 0
            }), { headers: corsHeaders() });
          }

          // Public storefront & riders query: ONLY return active and approved shops
          const res = await env.DB.prepare(`
            SELECT id, name, owner_name, phone, address, latitude, longitude, delivery_radius_km, is_active, category, created_at 
            FROM shops 
            WHERE is_active = 1 AND (approval_status IS NULL OR approval_status = 'approved') 
            ORDER BY created_at DESC
          `).all();
          return new Response(JSON.stringify({ shops: res.results || [] }), { headers: corsHeaders() });
        } catch(err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
        }
      }

      // POST: Admin creates a new partner shop
      if (request.method === "POST") {
        try {
          const adminAuth = await verifyAdminAuth(request, env);
          if (!adminAuth) {
            return new Response(JSON.stringify({ error: "Unauthorized: Admin session required" }), { status: 401, headers: corsHeaders() });
          }

          const body = await request.json();
          const { name, owner_name, phone, address, latitude, longitude, delivery_radius_km, is_active, category, email, passcode, password } = body;

          if (!name || latitude === undefined || longitude === undefined) {
            return new Response(JSON.stringify({ error: "Shop Name, Latitude, and Longitude are required." }), { status: 400, headers: corsHeaders() });
          }

          const id = 'shop_' + crypto.randomUUID().slice(0, 8);
          const lat = Number(latitude);
          const lng = Number(longitude);
          const radius = Number(delivery_radius_km) || 10.0;
          const active = (is_active === false || is_active === 0 || is_active === '0') ? 0 : 1;
          const cat = (category === 'grocery' || category === 'meat') ? category : 'all';
          const emailVal = (email || '').toLowerCase().trim();

          let hash = null;
          let salt = null;
          if (passcode && String(passcode).trim()) {
            salt = generateSalt();
            hash = await hashPassword(String(passcode).trim(), salt);
          }

          let pHash = null;
          let pSalt = null;
          if (password && String(password).trim()) {
            pSalt = generateSalt();
            pHash = await hashPassword(String(password).trim(), pSalt);
          }

          await env.DB.prepare(`
            INSERT INTO shops (
              id, name, owner_name, phone, address, latitude, longitude, 
              delivery_radius_km, is_active, category, email, passcode_hash, salt, 
              password_hash, password_salt, approval_status
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved')
          `).bind(id, name.trim(), (owner_name || '').trim(), (phone || '').trim(), (address || '').trim(), lat, lng, radius, active, cat, emailVal, hash, salt, pHash, pSalt).run();

          return new Response(JSON.stringify({
            success: true,
            shop: { id, name, owner_name, phone, address, latitude: lat, longitude: lng, delivery_radius_km: radius, is_active: active, category: cat, email: emailVal }
          }), { status: 201, headers: corsHeaders() });
        } catch(err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
        }
      }

      // PATCH: Admin updates an existing shop or approves pending application
      if (request.method === "PATCH") {
        try {
          const adminAuth = await verifyAdminAuth(request, env);
          if (!adminAuth) {
            return new Response(JSON.stringify({ error: "Unauthorized: Admin session required" }), { status: 401, headers: corsHeaders() });
          }

          const body = await request.json();
          const { id, name, owner_name, phone, address, latitude, longitude, delivery_radius_km, is_active, category, email, passcode, password, action } = body;

          if (!id) {
            return new Response(JSON.stringify({ error: "Shop ID is required for update." }), { status: 400, headers: corsHeaders() });
          }

          const existing = await env.DB.prepare("SELECT * FROM shops WHERE id = ?").bind(id).first();
          if (!existing) {
            return new Response(JSON.stringify({ error: "Shop not found." }), { status: 404, headers: corsHeaders() });
          }

          if (action === 'approve') {
            await env.DB.prepare("UPDATE shops SET approval_status = 'approved', is_active = 1 WHERE id = ?").bind(id).run();
            return new Response(JSON.stringify({ success: true, approvedId: id, message: "Shop approved and activated successfully!" }), { headers: corsHeaders() });
          }

          const newName = name !== undefined ? name.trim() : existing.name;
          const newOwner = owner_name !== undefined ? owner_name.trim() : existing.owner_name;
          const newPhone = phone !== undefined ? phone.trim() : existing.phone;
          const newAddress = address !== undefined ? address.trim() : existing.address;
          const newLat = latitude !== undefined ? Number(latitude) : existing.latitude;
          const newLng = longitude !== undefined ? Number(longitude) : existing.longitude;
          const newRadius = delivery_radius_km !== undefined ? Number(delivery_radius_km) : existing.delivery_radius_km;
          const newActive = is_active !== undefined ? ((is_active === false || is_active === 0 || is_active === '0') ? 0 : 1) : existing.is_active;
          const newCategory = category !== undefined ? category : (existing.category || 'all');
          const newEmail = email !== undefined ? email.toLowerCase().trim() : existing.email;

          await env.DB.prepare(`
            UPDATE shops 
            SET name = ?, owner_name = ?, phone = ?, address = ?, latitude = ?, longitude = ?, delivery_radius_km = ?, is_active = ?, category = ?, email = ?
            WHERE id = ?
          `).bind(newName, newOwner, newPhone, newAddress, newLat, newLng, newRadius, newActive, newCategory, newEmail, id).run();

          // If admin resets or updates merchant daily counter passcode
          if (passcode && String(passcode).trim()) {
            const salt = generateSalt();
            const hash = await hashPassword(String(passcode).trim(), salt);
            await env.DB.prepare("UPDATE shops SET passcode_hash = ?, salt = ? WHERE id = ?").bind(hash, salt, id).run();
          }

          // If admin resets or updates merchant master password
          if (password && String(password).trim()) {
            const pSalt = generateSalt();
            const pHash = await hashPassword(String(password).trim(), pSalt);
            await env.DB.prepare("UPDATE shops SET password_hash = ?, password_salt = ? WHERE id = ?").bind(pHash, pSalt, id).run();
          }

          return new Response(JSON.stringify({
            success: true,
            shop: { id, name: newName, owner_name: newOwner, phone: newPhone, address: newAddress, latitude: newLat, longitude: newLng, delivery_radius_km: newRadius, is_active: newActive, category: newCategory, email: newEmail }
          }), { headers: corsHeaders() });
        } catch(err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
        }
      }

      // DELETE: Admin removes a partner shop
      if (request.method === "DELETE") {
        try {
          const adminAuth = await verifyAdminAuth(request, env);
          if (!adminAuth) {
            return new Response(JSON.stringify({ error: "Unauthorized: Admin session required" }), { status: 401, headers: corsHeaders() });
          }

          const id = url.searchParams.get('id');
          if (!id) {
            return new Response(JSON.stringify({ error: "Shop ID is required." }), { status: 400, headers: corsHeaders() });
          }

          await env.DB.prepare("DELETE FROM shops WHERE id = ?").bind(id).run();
          await env.DB.prepare("DELETE FROM shop_sessions WHERE shop_id = ?").bind(id).run();
          return new Response(JSON.stringify({ success: true, deletedId: id }), { headers: corsHeaders() });
        } catch(err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
        }
      }
    }

    // ═══════════════════════════════════════════════════════════════
    // API: /api/shop/auth/* (Two-Tier Merchant Authentication)
    // ═══════════════════════════════════════════════════════════════
    if (url.pathname === "/api/shop/auth/login" && request.method === "POST") {
      try {
        const body = await request.json();
        const { email, passcode, password } = body;
        if (!email || (!passcode && !password)) {
          return new Response(JSON.stringify({ error: "Email and either Passcode or Password are required." }), { status: 400, headers: corsHeaders() });
        }

        const cleanEmail = email.toLowerCase().trim();
        const shop = await env.DB.prepare("SELECT * FROM shops WHERE LOWER(email) = ?").bind(cleanEmail).first();
        if (!shop) {
          return new Response(JSON.stringify({ error: "Invalid merchant credentials." }), { status: 401, headers: corsHeaders() });
        }

        if (shop.approval_status === 'pending') {
          return new Response(JSON.stringify({ error: "Your shop application is still under review by the admin." }), { status: 403, headers: corsHeaders() });
        }

        if (shop.approval_status === 'rejected' || shop.is_active == 0) {
          return new Response(JSON.stringify({ error: "This merchant account is currently inactive." }), { status: 403, headers: corsHeaders() });
        }

        let authenticated = false;
        let authMethod = 'passcode';

        // 1. Daily 6-digit counter passcode verification
        if (passcode && shop.passcode_hash && shop.salt) {
          const computedPasscode = await hashPassword(String(passcode).trim(), shop.salt);
          if (computedPasscode === shop.passcode_hash) {
            authenticated = true;
            authMethod = 'passcode';
          }
        }

        // 2. Master account password verification
        if (!authenticated && password) {
          const saltToUse = shop.password_salt || shop.salt;
          const hashToCompare = shop.password_hash || shop.passcode_hash;
          if (saltToUse && hashToCompare) {
            const computedPassword = await hashPassword(String(password).trim(), saltToUse);
            if (computedPassword === hashToCompare) {
              authenticated = true;
              authMethod = 'password';
            }
          }
        }

        if (!authenticated) {
          return new Response(JSON.stringify({ error: passcode ? "Incorrect 6-digit passcode." : "Incorrect password." }), { status: 401, headers: corsHeaders() });
        }

        const expires_at = Date.now() + (30 * 24 * 3600 * 1000); // 30 days
        const token = await signShopToken(shop.id, expires_at);
        // Stateless HMAC session token generated in memory (0 D1 writes!)

        const headers = corsHeaders();
        headers['Set-Cookie'] = `shop_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`;

        return new Response(JSON.stringify({
          success: true,
          token,
          authMethod,
          shop: {
            id: shop.id,
            name: shop.name,
            owner_name: shop.owner_name,
            phone: shop.phone,
            email: shop.email,
            category: shop.category,
            address: shop.address
          }
        }), { headers });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    // Forgot Password Endpoint
    if (url.pathname === "/api/shop/auth/forgot-password" && request.method === "POST") {
      try {
        const body = await request.json();
        const { email } = body;
        if (!email) {
          return new Response(JSON.stringify({ error: "Email is required." }), { status: 400, headers: corsHeaders() });
        }
        const cleanEmail = email.toLowerCase().trim();
        const shop = await env.DB.prepare("SELECT id, name, email FROM shops WHERE LOWER(email) = ?").bind(cleanEmail).first();
        if (!shop) {
          return new Response(JSON.stringify({ success: true, message: "If a registered shop matches this email, a reset code has been sent." }), { headers: corsHeaders() });
        }

        const resetCode = Math.floor(100000 + Math.random() * 900000).toString();
        const expiresAt = Date.now() + (15 * 60 * 1000); // 15 mins

        await env.DB.prepare("UPDATE shops SET reset_token = ?, reset_expires = ? WHERE id = ?").bind(resetCode, expiresAt, shop.id).run();

        if (env.RESEND_API_KEY) {
          await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { "Authorization": `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              from: "HiGroces Security <security@amorelot.com>",
              to: [cleanEmail],
              subject: "HiGroces Password Reset Code",
              html: `<div style="font-family:sans-serif; padding:20px; color:#111;">
                <h2>HiGroces Merchant Security</h2>
                <p>Your password reset code for store <strong>${shop.name}</strong> is:</p>
                <div style="font-size:2rem; font-weight:bold; letter-spacing:4px; color:#0C513F; margin:16px 0;">${resetCode}</div>
                <p>This code expires in 15 minutes. Note: Your daily counter 6-digit passcode remains unchanged.</p>
              </div>`
            })
          }).catch(err => console.warn("Resend email error:", err));
        }
        console.log(`[MERCHANT-DEV] Password Reset Code for ${cleanEmail}: ${resetCode}`);

        return new Response(JSON.stringify({ 
          success: true, 
          message: `Verification code sent to ${cleanEmail}. Enter the code and choose a new password.`,
          devCode: (!env.RESEND_API_KEY) ? resetCode : undefined
        }), { headers: corsHeaders() });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    // Reset Password Endpoint
    if (url.pathname === "/api/shop/auth/reset-password" && request.method === "POST") {
      try {
        const body = await request.json();
        const { email, code, new_password } = body;
        if (!email || !code || !new_password) {
          return new Response(JSON.stringify({ error: "Email, reset code, and new password are required." }), { status: 400, headers: corsHeaders() });
        }
        if (String(new_password).trim().length < 6) {
          return new Response(JSON.stringify({ error: "New password must be at least 6 characters." }), { status: 400, headers: corsHeaders() });
        }
        const cleanEmail = email.toLowerCase().trim();
        const shop = await env.DB.prepare("SELECT id, reset_token, reset_expires FROM shops WHERE LOWER(email) = ?").bind(cleanEmail).first();
        if (!shop || !shop.reset_token || shop.reset_token !== String(code).trim()) {
          return new Response(JSON.stringify({ error: "Invalid or expired reset code." }), { status: 400, headers: corsHeaders() });
        }
        if (shop.reset_expires && Date.now() > shop.reset_expires) {
          return new Response(JSON.stringify({ error: "Reset code has expired. Please request a new code." }), { status: 400, headers: corsHeaders() });
        }

        const pSalt = generateSalt();
        const pHash = await hashPassword(String(new_password).trim(), pSalt);
        await env.DB.prepare("UPDATE shops SET password_hash = ?, password_salt = ?, reset_token = NULL, reset_expires = NULL WHERE id = ?").bind(pHash, pSalt, shop.id).run();

        return new Response(JSON.stringify({ success: true, message: "Master Account Password updated successfully! You can now log in." }), { headers: corsHeaders() });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    if (url.pathname === "/api/shop/auth/session") {
      try {
        const shopAuth = await verifyShopAuth(request, env);
        if (!shopAuth) {
          return new Response(JSON.stringify({ authenticated: false }), { headers: corsHeaders() });
        }
        return new Response(JSON.stringify({
          authenticated: true,
          shop: {
            id: shopAuth.id,
            name: shopAuth.name,
            owner_name: shopAuth.owner_name,
            phone: shopAuth.phone,
            email: shopAuth.email,
            category: shopAuth.category,
            address: shopAuth.address
          }
        }), { headers: corsHeaders() });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    if (url.pathname === "/api/shop/auth/logout" && request.method === "POST") {
      try {
        const authHeader = request.headers.get('Authorization') || '';
        let token = authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : null;
        if (!token) {
          const cookie = request.headers.get('Cookie') || '';
          const match = cookie.match(/shop_session=([a-zA-Z0-9_\-]+)/);
          if (match) token = match[1];
        }
        if (token && !token.startsWith("shptkn_")) {
          try { await env.DB.prepare("DELETE FROM shop_sessions WHERE token = ?").bind(token).run(); } catch(e) {}
        }
        // Zero D1 writes on stateless logout!
        const headers = corsHeaders();
        headers['Set-Cookie'] = `shop_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
        return new Response(JSON.stringify({ success: true, message: "Logged out" }), { headers });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    // ═══════════════════════════════════════════════════════════════
    // API: /api/partner/apply (Public Partner Shop Onboarding Application)
    // ═══════════════════════════════════════════════════════════════
    if (url.pathname === "/api/partner/apply" && request.method === "POST") {
      try {
        const body = await request.json();
        const { 
          name, owner_name, phone, email, password, passcode, category, address, 
          latitude, longitude, delivery_radius_km,
          fssai_number, upi_id, gstin, storefront_image, owner_id_proof 
        } = body;

        if (!name || !email || (!passcode && !password) || latitude === undefined || longitude === undefined) {
          return new Response(JSON.stringify({ error: "Shop Name, Email, Password, Passcode, Latitude, and Longitude are required." }), { status: 400, headers: corsHeaders() });
        }

        const passcodeStr = String(passcode || '').trim();
        if (passcodeStr && !/^\d{6}$/.test(passcodeStr)) {
          return new Response(JSON.stringify({ error: "Daily counter passcode must be exactly 6 numeric digits." }), { status: 400, headers: corsHeaders() });
        }

        const passwordStr = String(password || '').trim();
        if (passwordStr && passwordStr.length < 6) {
          return new Response(JSON.stringify({ error: "Master account password must be at least 6 characters." }), { status: 400, headers: corsHeaders() });
        }

        const existing = await env.DB.prepare("SELECT id FROM shops WHERE LOWER(email) = LOWER(?)").bind(email.trim()).first();
        if (existing) {
          return new Response(JSON.stringify({ error: "A partner shop with this login email is already registered." }), { status: 400, headers: corsHeaders() });
        }

        // Salt and hash 6-digit daily passcode
        const salt = generateSalt();
        const hash = passcodeStr ? await hashPassword(passcodeStr, salt) : null;

        // Salt and hash master account password
        const pSalt = generateSalt();
        const pHash = passwordStr ? await hashPassword(passwordStr, pSalt) : null;

        const id = 'shop_' + crypto.randomUUID().slice(0, 8);
        const lat = Number(latitude);
        const lng = Number(longitude);
        const radius = Number(delivery_radius_km) || 10.0;
        const cat = (category === 'grocery' || category === 'meat') ? category : 'all';

        await env.DB.prepare(`
          INSERT INTO shops (
            id, name, owner_name, phone, email, passcode_hash, salt, 
            password_hash, password_salt, category, address, latitude, 
            longitude, delivery_radius_km, is_active, approval_status, created_at,
            fssai_number, upi_id, gstin, storefront_image, owner_id_proof
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', datetime('now'), ?, ?, ?, ?, ?)
        `).bind(
          id, name.trim(), (owner_name || '').trim(), (phone || '').trim(), 
          email.toLowerCase().trim(), hash, salt, pHash, pSalt, cat, 
          (address || '').trim(), lat, lng, radius,
          (fssai_number || '').trim(), (upi_id || '').trim(), (gstin || '').trim().toUpperCase(), (storefront_image || ''), (owner_id_proof || '').trim()
        ).run();

        return new Response(JSON.stringify({
          success: true,
          message: "🎉 Partner application submitted successfully! Your shop profile has been placed in the Admin Verification Queue. Once approved, you can log in to your merchant portal at /shop."
        }), { status: 201, headers: corsHeaders() });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    // ═══════════════════════════════════════════════════════════════
    // API: /api/subscriptions (Daily Repeat Engine)
    // ═══════════════════════════════════════════════════════════════
    if (url.pathname === "/api/subscriptions") {
      // GET: List all subscriptions (Admin)
      if (request.method === "GET") {
        try {
          const res = await env.DB.prepare("SELECT * FROM subscriptions ORDER BY datetime(created_at) DESC LIMIT 100").all();
          return new Response(JSON.stringify({ subscriptions: res.results || [] }), { headers: corsHeaders() });
        } catch(err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
        }
      }

      // POST: Customer starts new subscription
      if (request.method === "POST") {
        try {
          const body = await request.json();
          const id = crypto.randomUUID();
          await env.DB.prepare(`
            INSERT INTO subscriptions (
              id, customer_name, customer_phone, delivery_address, delivery_zone,
              plan_type, plan_title, price_per_day, frequency, status, start_date, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, datetime('now'))
          `).bind(
            id,
            body.customer_name || 'Subscriber',
            body.customer_phone || '',
            body.delivery_address || '',
            body.delivery_zone || 'HSR Layout',
            body.plan_type || 'gym_chicken_breast',
            body.plan_title || 'Gym Rat 30-Day Protein',
            Number(body.price_per_day) || 140,
            body.frequency || 'daily',
            body.start_date || new Date().toISOString().split('T')[0]
          ).run();

          return new Response(JSON.stringify({ success: true, id }), { status: 201, headers: corsHeaders() });
        } catch(err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
        }
      }

      // PATCH: Admin / Customer pause or cancel subscription
      if (request.method === "PATCH") {
        try {
          const body = await request.json();
          const { id, status } = body;
          if (!id || !status) {
            return new Response(JSON.stringify({ error: "id and status required" }), { status: 400, headers: corsHeaders() });
          }
          await env.DB.prepare("UPDATE subscriptions SET status = ? WHERE id = ?").bind(status, id).run();
          return new Response(JSON.stringify({ success: true, id, status }), { headers: corsHeaders() });
        } catch(err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
        }
      }
    }

    // ═══════════════════════════════════════════════════════════════
    // API: /api/mandi-sheet (Consolidated Wholesale Market List)
    // ═══════════════════════════════════════════════════════════════
    if (url.pathname === "/api/mandi-sheet") {
      try {
        const scheduledOrders = await env.DB.prepare(`
          SELECT * FROM orders 
          WHERE order_type = 'fresh_tmrw' 
          AND status IN ('scheduled', 'pending', 'preparing')
          ORDER BY datetime(created_at) DESC
        `).all();

        const ordersList = scheduledOrders.results || [];
        const itemMap = {};

        ordersList.forEach(o => {
          const items = typeof o.items === 'string' ? JSON.parse(o.items || '[]') : (o.items || []);
          items.forEach(i => {
            const key = i.name;
            if (!itemMap[key]) {
              itemMap[key] = {
                name: i.name,
                unit: i.unit || 'kg',
                totalQty: 0,
                orderCount: 0,
                emoji: i.emoji || '🥬'
              };
            }
            itemMap[key].totalQty += (Number(i.qty) || 1);
            itemMap[key].orderCount += 1;
          });
        });

        return new Response(JSON.stringify({
          totalOrders: ordersList.length,
          mandiList: Object.values(itemMap)
        }), { headers: corsHeaders() });
      } catch(err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    // ═══════════════════════════════════════════════════════════════
    // API: /api/rider/location (Zero D1 Writes: Ephemeral In-Memory GPS Telemetry)
    // ═══════════════════════════════════════════════════════════════
    if (url.pathname === "/api/rider/location") {
      if (request.method === "POST") {
        try {
          const body = await request.json();
          const { orderId, lat, lng, heading, speed, riderName } = body;
          if (!orderId || lat === undefined || lng === undefined) {
            return new Response(JSON.stringify({ error: "orderId, lat, and lng are required" }), { status: 400, headers: corsHeaders(request) });
          }
          riderLocationsMap.set(orderId, {
            lat: Number(lat),
            lng: Number(lng),
            heading: Number(heading || 0),
            speed: Number(speed || 0),
            riderName: riderName || 'Rider',
            updated_at: Date.now()
          });
          return new Response(JSON.stringify({ success: true, d1_writes: 0 }), { headers: corsHeaders(request) });
        } catch(e) {
          return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: corsHeaders(request) });
        }
      }

      if (request.method === "GET") {
        const orderId = url.searchParams.get('orderId');
        if (!orderId) {
          return new Response(JSON.stringify({ error: "orderId query param required" }), { status: 400, headers: corsHeaders(request) });
        }
        const loc = riderLocationsMap.get(orderId);
        if (loc && (Date.now() - loc.updated_at < 60000)) {
          return new Response(JSON.stringify({ success: true, location: loc }), { headers: corsHeaders(request) });
        }
        return new Response(JSON.stringify({ success: false, location: null }), { headers: corsHeaders(request) });
      }
    }

    // ═══════════════════════════════════════════════════════════════
    // API: /api/orders
    // ═══════════════════════════════════════════════════════════════
    if (url.pathname === "/api/orders") {
      // Auto-expire instant orders (throttled background task, 0-latency)
      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(runExpirySweep(env.DB));
      } else {
        await runExpirySweep(env.DB);
      }

      // POST: Place a new order (Customer)
      if (request.method === "POST") {
        try {
          const body = await request.json();
          const id = crypto.randomUUID();
          const itemsStr = typeof body.items === 'string' ? body.items : JSON.stringify(body.items || []);
          
          const order_type = body.order_type || 'instant';
          const delivery_slot = body.delivery_slot || (order_type === 'fresh_tmrw' ? 'Tomorrow Morning (6:30 AM - 8:00 AM)' : 'Instant (15 mins)');
          const initialStatus = order_type === 'fresh_tmrw' ? 'scheduled' : 'pending';

          // Generate 4-digit dynamic delivery OTP
          const delivery_otp = Math.floor(1000 + Math.random() * 9000).toString();

          const cust_lat = (body.cust_lat !== undefined && body.cust_lat !== null && body.cust_lat !== '') ? Number(body.cust_lat) : null;
          const cust_lng = (body.cust_lng !== undefined && body.cust_lng !== null && body.cust_lng !== '') ? Number(body.cust_lng) : null;
          let shop_id = (body.shop_id && String(body.shop_id).trim()) ? String(body.shop_id).trim() : null;

          // 🧠 Smart Shop Routing:
          // Check if order contains interactive custom carved butcher cuts (carved in 3D butcher mode)
          let hasCustomButcherCuts = false;
          let parsedItems = [];
          try {
            parsedItems = typeof body.items === 'string' ? JSON.parse(body.items) : (body.items || []);
            hasCustomButcherCuts = parsedItems.some(it => {
              const n = (it.name || '').toLowerCase();
              const c = (it.category || '').toLowerCase();
              return c === 'custom' || it.isButcher || it.isCustom || it.custom_cuts ||
                     n.includes('(custom cut)') || n.includes('harvested cut') || n.includes('butcher cut');
            });
          } catch(e) {}

          const shopRes = await env.DB.prepare("SELECT * FROM shops WHERE is_active = 1").all();
          const activeShops = shopRes.results || [];

          let finalShop = null;

          if (hasCustomButcherCuts) {
            // Strictly requires a butcher shop (category: 'meat' or 'all')
            const butcherShops = activeShops.filter(s => s.category === 'meat' || s.category === 'all');
            if (shop_id) {
              finalShop = butcherShops.find(s => s.id === shop_id);
            }
            if (finalShop && cust_lat && cust_lng) {
              const d = haversineKm(cust_lat, cust_lng, finalShop.latitude, finalShop.longitude);
              const radius = Number(finalShop.delivery_radius_km) || 15.0;
              if (d > radius) finalShop = null;
            }
            if (!finalShop && butcherShops.length > 0) {
              if (cust_lat && cust_lng) {
                let closest = null;
                let minD = Infinity;
                for (const s of butcherShops) {
                  const d = haversineKm(cust_lat, cust_lng, s.latitude, s.longitude);
                  const radius = Number(s.delivery_radius_km) || 15.0;
                  if (d <= radius && d < minD) {
                    minD = d;
                    closest = s;
                  }
                }
                finalShop = closest;
              } else {
                finalShop = butcherShops[0];
              }
            }

            if (!finalShop) {
              return new Response(JSON.stringify({ 
                success: false,
                error: "No meat shop near you: No active butcher hub is available to fulfill custom meat cuts in your area." 
              }), { status: 400, headers: corsHeaders(request) });
            }
          } else {
            // Standard catalog order (pre-packaged chicken, eggs, grocery, etc.)
            // Route to active shop in customer's delivery zone
            if (shop_id) {
              finalShop = activeShops.find(s => s.id === shop_id);
            }
            if (finalShop && cust_lat && cust_lng) {
              const d = haversineKm(cust_lat, cust_lng, finalShop.latitude, finalShop.longitude);
              const radius = Number(finalShop.delivery_radius_km) || 15.0;
              if (d > radius) finalShop = null;
            }
            if (!finalShop && activeShops.length > 0) {
              if (cust_lat && cust_lng) {
                let closest = null;
                let minD = Infinity;
                for (const s of activeShops) {
                  const d = haversineKm(cust_lat, cust_lng, s.latitude, s.longitude);
                  const radius = Number(s.delivery_radius_km) || 15.0;
                  if (d <= radius && d < minD) {
                    minD = d;
                    closest = s;
                  }
                }
                finalShop = closest;
              } else {
                finalShop = activeShops[0];
              }
            }

            if (!finalShop) {
              return new Response(JSON.stringify({ 
                success: false,
                error: "Delivery not available: No partner store is currently delivering to your location." 
              }), { status: 400, headers: corsHeaders(request) });
            }
          }

          shop_id = finalShop.id;

          let user_id = body.user_id ? String(body.user_id).trim() : null;
          if (!user_id) {
            try {
              const token = getCustomerSessionToken(request);
              if (token) {
                const sRow = await env.DB.prepare("SELECT user_id FROM sessions WHERE id = ? AND expires_at > ?").bind(token, Date.now()).first();
                if (sRow) user_id = sRow.user_id;
              }
            } catch(e) {}
          }

          await env.DB.prepare(`
            INSERT INTO orders (
              id, customer_name, customer_phone, delivery_address, 
              special_notes, items, subtotal, delivery_fee, total_price, 
              status, delivery_zone, delivery_otp, order_type, delivery_slot,
              cust_lat, cust_lng, shop_id, user_id, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
          `).bind(
            id,
            body.customer_name || 'Customer',
            body.customer_phone || '',
            body.delivery_address || '',
            body.special_notes || '',
            itemsStr,
            Number(body.subtotal) || 0,
            Number(body.delivery_fee) || 0,
            Number(body.total_price) || 0,
            initialStatus,
            body.delivery_zone || 'HSR Layout',
            delivery_otp,
            order_type,
            delivery_slot,
            cust_lat,
            cust_lng,
            shop_id,
            user_id
          ).run();

          const created = { 
            ...body, 
            id, 
            status: initialStatus, 
            delivery_otp, 
            order_type, 
            delivery_slot, 
            cust_lat, 
            cust_lng, 
            shop_id, 
            user_id,
            created_at: new Date().toISOString()
          };
          return new Response(JSON.stringify({ success: true, order: created }), {
            status: 201,
            headers: corsHeaders(request)
          });
        } catch (err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders(request) });
        }
      }

      // GET: Query orders
      if (request.method === "GET") {
        try {
          const orderId = url.searchParams.get('orderId');
          const userId = url.searchParams.get('userId');
          const zone = url.searchParams.get('zone');
          const rider = url.searchParams.get('rider');
          const isShop = url.searchParams.get('shop') === 'true';
          const isAdmin = url.searchParams.get('admin') === 'true';

          // A0. Customer Order History Query
          let targetUserId = userId;
          if (!targetUserId && (url.searchParams.get('my_orders') === 'true' || url.searchParams.get('customer') === 'true')) {
            const token = getCustomerSessionToken(request);
            if (token) {
              const sRow = await env.DB.prepare("SELECT user_id FROM sessions WHERE id = ? AND expires_at > ?").bind(token, Date.now()).first();
              if (sRow) targetUserId = sRow.user_id;
            }
          }
          if (targetUserId) {
            const userOrders = await env.DB.prepare("SELECT * FROM orders WHERE user_id = ? ORDER BY datetime(created_at) DESC LIMIT 50").bind(targetUserId).all();
            return new Response(JSON.stringify({ orders: userOrders.results || [] }), { headers: corsHeaders(request) });
          }

          // A. Admin Portal Query
          if (isAdmin) {
            const adminAuth = await verifyAdminAuth(request, env);
            if (!adminAuth) {
              return new Response(JSON.stringify({ error: "Unauthorized: Admin session required" }), { 
                status: 401, 
                headers: corsHeaders() 
              });
            }

            const shopFilter = url.searchParams.get('shop_id');
            let query = "SELECT * FROM orders";
            let params = [];
            if (shopFilter && shopFilter !== 'all') {
              query += " WHERE shop_id = ?";
              params.push(shopFilter);
            }
            query += " ORDER BY datetime(created_at) DESC LIMIT 100";

            const allOrdersRes = params.length > 0 
              ? await env.DB.prepare(query).bind(...params).all()
              : await env.DB.prepare(query).all();
            const allOrders = allOrdersRes.results || [];

            let totalRevenue = 0;
            let pendingCount = 0;
            let scheduledCount = 0;
            let preparingCount = 0;
            let inTransitCount = 0;
            let deliveredCount = 0;

            allOrders.forEach(o => {
              if (o.status !== 'cancelled' && o.status !== 'expired') {
                totalRevenue += Number(o.total_price) || 0;
              }
              if (o.status === 'scheduled') scheduledCount++;
              else if (o.status === 'pending') pendingCount++;
              else if (o.status === 'preparing' || o.status === 'packed') preparingCount++;
              else if (o.status === 'accepted') inTransitCount++;
              else if (o.status === 'delivered') deliveredCount++;
            });

            return new Response(JSON.stringify({
              orders: allOrders,
              stats: {
                totalOrders: allOrders.length,
                totalRevenue: Math.round(totalRevenue),
                pendingCount,
                scheduledCount,
                preparingCount,
                inTransitCount,
                deliveredCount
              }
            }), { headers: corsHeaders() });
          }

          // B. Customer Tracking Query
          if (orderId) {
            const order = await env.DB.prepare(`
              SELECT 
                o.*, 
                s.name as shop_name, 
                s.latitude as shop_lat, 
                s.longitude as shop_lng, 
                s.address as shop_address, 
                s.category as shop_category,
                s.phone as shop_phone
              FROM orders o
              LEFT JOIN shops s ON o.shop_id = s.id
              WHERE o.id = ?
            `).bind(orderId).first();
            if (!order) {
              return new Response(JSON.stringify({ error: "Order not found" }), { status: 404, headers: corsHeaders() });
            }
            return new Response(JSON.stringify({ order }), { headers: corsHeaders() });
          }

          // C. Shop / Butcher Portal Query (Strict Merchant Privacy Lock)
          if (isShop) {
            const shopAuth = await verifyShopAuth(request, env);
            const adminAuth = await verifyAdminAuth(request, env);

            if (!shopAuth && !adminAuth) {
              return new Response(JSON.stringify({ error: "Unauthorized: Merchant login required", requireLogin: true }), { status: 401, headers: corsHeaders() });
            }

            let targetShopId = null;
            if (shopAuth) {
              // 🔒 STRICT PRIVACY LOCK: Shopkeeper can ONLY view orders belonging to their own shop!
              targetShopId = shopAuth.id;
            } else if (adminAuth) {
              targetShopId = url.searchParams.get('shop_id') || url.searchParams.get('shopId');
            }

            let shopQuery = `
              SELECT * FROM orders 
              WHERE status IN ('pending', 'preparing', 'packed', 'scheduled') 
              AND datetime(created_at) >= datetime('now', '-12 hours')
            `;
            let params = [];
            if (targetShopId && targetShopId !== 'all') {
              shopQuery += ` AND shop_id = ?`;
              params.push(targetShopId);
            } else if (zone && zone !== 'all') {
              shopQuery += ` AND delivery_zone = ?`;
              params.push(zone);
            }
            shopQuery += ` ORDER BY datetime(created_at) DESC LIMIT 50`;

            const res = params.length > 0 
              ? await env.DB.prepare(shopQuery).bind(...params).all()
              : await env.DB.prepare(shopQuery).all();

            return new Response(JSON.stringify({ orders: res.results || [] }), { headers: corsHeaders() });
          }

          // D. Rider Dashboard Query
          let pendingOrders = [];
          let activeOrders = [];

          if (zone) {
            let riderQuery = `
              SELECT 
                o.*, 
                s.name as shop_name, 
                s.address as shop_address, 
                s.latitude as shop_lat, 
                s.longitude as shop_lng 
              FROM orders o
              LEFT JOIN shops s ON o.shop_id = s.id
              WHERE (o.status = 'pending' OR o.status = 'packed')
              AND datetime(o.created_at) >= datetime('now', '-8 hours')
            `;
            let rParams = [];
            if (zone !== 'all' && zone !== 'All Zones') {
              riderQuery += ` AND (o.delivery_zone = ? OR s.name = ? OR o.shop_id = ?)`;
              rParams.push(zone, zone, zone);
            }
            riderQuery += ` ORDER BY datetime(o.created_at) DESC`;

            const res = rParams.length > 0 
              ? await env.DB.prepare(riderQuery).bind(...rParams).all()
              : await env.DB.prepare(riderQuery).all();

            pendingOrders = (res.results || []).map(o => {
              const { delivery_otp, ...safe } = o;
              return safe;
            });
          }

          if (rider) {
            const res = await env.DB.prepare(`
              SELECT 
                o.*, 
                s.name as shop_name, 
                s.address as shop_address, 
                s.latitude as shop_lat, 
                s.longitude as shop_lng 
              FROM orders o
              LEFT JOIN shops s ON o.shop_id = s.id
              WHERE o.status = 'accepted' AND o.rider_name = ? 
              ORDER BY datetime(o.created_at) DESC
            `).bind(rider).all();
            activeOrders = (res.results || []).map(o => {
              const { delivery_otp, ...safe } = o;
              return safe;
            });
          }

          return new Response(JSON.stringify({ pendingOrders, activeOrders }), { headers: corsHeaders() });
        } catch (err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
        }
      }

      // PATCH: Update order status
      if (request.method === "PATCH") {
        try {
          const body = await request.json();
          const { id, status, rider_name, otp } = body;

          if (!id || !status) {
            return new Response(JSON.stringify({ error: "id and status are required" }), { status: 400, headers: corsHeaders(request) });
          }

          const existing = await env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(id).first();
          if (!existing) {
            return new Response(JSON.stringify({ error: "Order not found" }), { status: 404, headers: corsHeaders(request) });
          }

          const adminAuth = await verifyAdminAuth(request, env);
          const isAdminOverride = !!adminAuth;

          // 1. Super Admin Override: Full authority to force ANY status (cancelled, delivered, expired, etc.)
          if (isAdminOverride) {
            if (rider_name) {
              await env.DB.prepare("UPDATE orders SET status = ?, rider_name = ? WHERE id = ?").bind(status, rider_name, id).run();
            } else {
              await env.DB.prepare("UPDATE orders SET status = ? WHERE id = ?").bind(status, id).run();
            }
            return new Response(JSON.stringify({ success: true, id, status, adminOverride: true }), { headers: corsHeaders(request) });
          }

          // 2. Customer Cancellation Handling (Strict 60-Second Dark Store Rule)
          if (status === 'cancelled') {
            if (existing.status === 'delivered') {
              return new Response(JSON.stringify({ error: "Order already delivered." }), { status: 400, headers: corsHeaders(request) });
            }

            // Enforce strict 60s cancellation window from order placement
            if (existing.created_at) {
              const s = String(existing.created_at || '').trim();
              const utcStr = (s.endsWith('Z') || s.includes('+')) ? s : s.replace(' ', 'T') + 'Z';
              const orderCreatedMs = new Date(utcStr).getTime();
              if (!isNaN(orderCreatedMs)) {
                const elapsedSecs = (Date.now() - orderCreatedMs) / 1000;
                if (elapsedSecs > 60) {
                  return new Response(JSON.stringify({ 
                    error: "Cancellation window closed: Orders can only be cancelled within 60 seconds of checkout." 
                  }), { status: 400, headers: corsHeaders(request) });
                }
              }
            }

            if (existing.status === 'preparing' || existing.status === 'packed' || existing.status === 'accepted') {
              return new Response(JSON.stringify({ 
                error: "Cannot cancel order: Dark store staff has already begun picking and packing your basket." 
              }), { status: 400, headers: corsHeaders(request) });
            }

            await env.DB.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ?").bind(id).run();
            return new Response(JSON.stringify({ success: true, id, status: 'cancelled' }), { headers: corsHeaders(request) });
          }

          // 3. Rider Handover Delivery with 4-Digit OTP Verification
          if (status === 'delivered') {
            if (existing.delivery_otp) {
              const submittedOtp = (otp || '').toString().trim();
              if (!submittedOtp || submittedOtp !== existing.delivery_otp.toString()) {
                return new Response(JSON.stringify({ 
                  error: "Invalid Handover PIN! Please ask the customer at the door for the 4-digit code shown on their tracking screen." 
                }), { status: 400, headers: corsHeaders(request) });
              }
            }

            await env.DB.prepare("UPDATE orders SET status = 'delivered' WHERE id = ?").bind(id).run();
            return new Response(JSON.stringify({ success: true, id, status: 'delivered' }), { headers: corsHeaders(request) });
          }

          // 4. Shop & Rider Status Updates
          if (rider_name) {
            await env.DB.prepare("UPDATE orders SET status = ?, rider_name = ? WHERE id = ?").bind(status, rider_name, id).run();
          } else {
            await env.DB.prepare("UPDATE orders SET status = ? WHERE id = ?").bind(status, id).run();
          }

          return new Response(JSON.stringify({ success: true, id, status, rider_name }), { headers: corsHeaders(request) });
        } catch (err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders(request) });
        }
      }

      // DELETE: Super Admin can delete test orders
      if (request.method === "DELETE") {
        try {
          const adminAuth = await verifyAdminAuth(request, env);
          if (!adminAuth || !isFounder(adminAuth)) {
            return new Response(JSON.stringify({ error: "Access denied: Only Founder Admins can delete order records." }), { status: 403, headers: corsHeaders() });
          }
          const orderId = url.searchParams.get('id') || (await request.json().catch(() => ({}))).id;
          if (!orderId) {
            return new Response(JSON.stringify({ error: "Order ID is required" }), { status: 400, headers: corsHeaders() });
          }
          await env.DB.prepare("DELETE FROM orders WHERE id = ?").bind(orderId).run();
          return new Response(JSON.stringify({ success: true, deleted: orderId }), { headers: corsHeaders() });
        } catch(err) {
          return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
        }
      }
    }

    // 3. Static Assets: Serve index.html, custom.html, rider.html, shop.html, admin.html, PWA, CSS
    if (env.ASSETS) {
      const response = await env.ASSETS.fetch(request);
      const pathname = url.pathname;
      if (pathname.endsWith('.html') || pathname === '/' || pathname === '/admin' || pathname === '/partner' || pathname === '/shop' || pathname === '/rider' || pathname === '/track') {
        const newHeaders = new Headers(response.headers);
        newHeaders.set('Cache-Control', 'no-cache, no-store, must-revalidate');
        newHeaders.set('Pragma', 'no-cache');
        newHeaders.set('Expires', '0');
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: newHeaders
        });
      }
      return response;
    }

    return new Response("Not found", { status: 404 });
  }
};
