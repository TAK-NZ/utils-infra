import express from 'express';
import WebSocket from 'ws';
import fs from 'fs';
import path from 'path';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';

const app = express();
app.use(express.json({ 
  limit: '50mb',
  verify: (req, res, buf, encoding) => {
    // Store raw body for debugging truncated requests
    req.rawBody = buf;
  }
}));

// Add request timeout middleware
app.use((req, res, next) => {
  req.setTimeout(30000); // 30 second timeout
  res.setTimeout(30000);
  next();
});
const PORT = process.env.PORT || 3000;
const CONFIG_BUCKET = process.env.CONFIG_BUCKET;
const CONFIG_KEY = process.env.CONFIG_KEY || 'ETL-Util-AIS-Proxy-Api-Keys.json';
const DEBUG = process.env.DEBUG === 'true';
const CACHE_FILE = '/data/vessel-cache.json';
// Long-lived store of static vessel identity (name/callsign/type/dims/IMO).
// Kept separate from vesselCache so identity survives position-TTL eviction.
const STATIC_IDENTITY_FILE = '/data/vessel-identity.json';

const s3Client = new S3Client({ region: process.env.AWS_REGION || 'ap-southeast-2' });

// In-memory caches with size limits
const vesselCache = new Map();
const apiKeyCache = new Map();
const rateLimitCache = new Map();
const clientStatusCache = new Map(); // Track AIS upload clients
// Long-lived static identity: MMSI -> { NAME, CALLSIGN, TYPE, IMO, A, B, C, D, source, lastLearned }
// Not evicted by the position TTL, so a name learned once is re-applied whenever a
// vessel record is (re)created after eviction.
const staticIdentityCache = new Map();
const MAX_VESSEL_CACHE_SIZE = 50000;
const MAX_STATIC_IDENTITY_CACHE_SIZE = 100000;
// Static identity lives far longer than a position fix. 90 days keeps names across
// long absences while still bounding the file so unseen vessels eventually age out.
const STATIC_IDENTITY_TTL = 90 * 24 * 3600000; // 90 days
const MAX_RATE_LIMIT_CACHE_SIZE = 10000;
const RATE_LIMIT_PER_MINUTE = 600;
const MARINESIA_DEFAULT_POLL_INTERVAL = 60000; // Default 60s, overridden by S3 config or env var
// How long a vessel stays in the cache after its last update. Configurable with "vesselTtlMinutes" in the
// S3 config (or the VESSEL_TTL_MINUTES env var); the S3 value wins. Applied whenever the config is (re)loaded.
const DEFAULT_VESSEL_TTL_MINUTES = 60;
const MIN_VESSEL_TTL_MINUTES = 5; // the cleanup sweep runs every 5 minutes
const MAX_VESSEL_TTL_MINUTES = 24 * 60;
function resolveVesselTtlMs(keys) {
  const raw = keys?.vesselTtlMinutes ?? process.env.VESSEL_TTL_MINUTES;
  const minutes = Number(raw);
  if (raw === undefined || raw === null || raw === '' || !Number.isFinite(minutes) || minutes <= 0) {
    return DEFAULT_VESSEL_TTL_MINUTES * 60000;
  }
  return Math.min(Math.max(minutes, MIN_VESSEL_TTL_MINUTES), MAX_VESSEL_TTL_MINUTES) * 60000;
}
let vesselCacheTtlMs = resolveVesselTtlMs(null);
const MARINESIA_BOUNDING_BOX = {
  lat_min: -48.0, lat_max: -34.0,
  long_min: 166.0, long_max: 179.0
};

// ITU-assigned Maritime Identification Digits (MIDs) per ITU-R M.585
const VALID_MIDS = new Set([
  // Europe (201-279)
  201,202,203,204,205,206,207,208,209,210,211,212,213,214,215,216,218,219,220,
  224,225,226,227,228,229,230,231,232,233,234,235,236,237,238,239,240,241,242,
  243,244,245,246,247,248,249,250,251,252,253,254,255,256,257,258,259,260,261,
  262,263,264,265,266,267,268,269,270,271,272,273,274,275,276,277,278,279,
  // Americas (301-379)
  301,303,304,305,306,307,308,309,310,311,312,314,316,319,321,323,325,327,328,
  329,330,331,332,334,336,338,339,341,343,345,347,348,349,350,351,352,353,354,
  355,356,357,358,359,361,362,364,366,367,368,369,370,371,372,373,374,375,376,
  377,378,379,
  // Asia (401-478)
  401,403,405,408,410,412,413,414,416,417,419,422,423,425,428,431,432,434,436,
  437,438,440,441,443,445,447,450,451,453,455,456,457,459,460,461,462,463,466,
  467,468,469,470,471,472,473,475,477,478,
  // Oceania (501-578)
  501,503,506,508,510,511,512,514,515,516,518,520,521,523,525,529,531,533,536,
  538,540,542,544,546,548,550,553,555,557,559,561,563,564,565,566,567,570,572,
  574,576,577,578,
  // Africa (601-679)
  601,603,605,607,608,609,610,611,612,613,614,615,616,617,618,619,620,621,622,
  624,625,626,627,629,630,631,632,633,634,635,636,637,638,642,644,645,647,649,
  650,654,655,656,657,659,660,661,662,663,664,665,666,667,668,669,670,671,672,
  674,675,676,677,678,679,
  // Pacific/misc (701-775)
  701,710,720,725,730,735,740,745,750,755,760,765,770,775
]);

// Validate MMSI against ITU MID assignments
// Supports: standard vessels (MIDxxxxxx), AtoN (99MIDxxxx), coast (00MIDxxxx),
//           group (0MIDxxxxx), SAR aircraft (111MIDxxx), and short base stations
function isValidMMSI(mmsi) {
  const s = String(mmsi);
  let mid;
  if (s.startsWith('99') && s.length === 9) {
    mid = parseInt(s.substring(2, 5)); // AtoN: 99MIDxxxx
  } else if (s.startsWith('111') && s.length === 9) {
    mid = parseInt(s.substring(3, 6)); // SAR aircraft: 111MIDxxx
  } else if (s.startsWith('00') && s.length === 9) {
    mid = parseInt(s.substring(2, 5)); // Coast station: 00MIDxxxx
  } else if (s.startsWith('0') && s.length === 9) {
    mid = parseInt(s.substring(1, 4)); // Group: 0MIDxxxxx
  } else if (s.length >= 7 && s.length <= 9) {
    mid = parseInt(s.substring(0, 3)); // Standard vessel or short base station
  } else {
    return false;
  }
  return VALID_MIDS.has(mid);
}

// Sanitize log input to prevent log injection
function sanitizeLogInput(input) {
  if (typeof input !== 'string') return String(input);
  return input.replace(/[\r\n\t]/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '');
}

// Cache the loaded config and apply the runtime settings it carries
function setCachedConfig(config) {
  apiKeyCache.set('keys', { data: config, timestamp: Date.now() });
  const ttlMs = resolveVesselTtlMs(config);
  if (ttlMs !== vesselCacheTtlMs) {
    console.log(`Vessel retention set to ${Math.round(ttlMs / 60000)} minutes`);
    vesselCacheTtlMs = ttlMs;
  }
}
// Load API keys from S3
async function loadApiKeys() {
  const cached = apiKeyCache.get('keys');
  if (cached && Date.now() - cached.timestamp < 3600000) return cached.data;
  
  if (!CONFIG_BUCKET) {
    console.warn('CONFIG_BUCKET not set, using public mode');
    const config = { users: {}, _publicMode: true };
    setCachedConfig(config);
    return config;
  }
  
  try {
    const command = new GetObjectCommand({
      Bucket: CONFIG_BUCKET,
      Key: CONFIG_KEY
    });
    
    const response = await s3Client.send(command);
    const body = await response.Body.transformToString();
    const keys = JSON.parse(body);
    
    setCachedConfig(keys);
    return keys;
  } catch (error) {
    console.error('Failed to load API keys from S3:', sanitizeLogInput(error.message || ''));
    const config = { users: {}, _publicMode: true };
    setCachedConfig(config);
    return config;
  }
}

// Upstream AIS data providers. Open Waters speaks the aisstream.io WebSocket protocol (the message format that
// processAISMessage reads), so a provider only needs its URL and the config section holding its key.
const AIS_PROVIDERS = {
  openwaters: { name: 'Open Waters', url: 'wss://ais.openwaters.io/v0/stream' }
};
const DEFAULT_AIS_PROVIDER = 'openwaters';
// Providers that no longer exist. A config that still lists one keeps working: it is skipped with one warning.
const RETIRED_AIS_PROVIDERS = {
  aisstream: 'AISStream (aisstream.io) has shut down'
};
const warnedProviders = new Set();

// Resolve which providers to run from the S3 config. Preferred form is an array,
// e.g. "aisProviders": ["openwaters"], which runs every listed provider side by side.
// The older single-value "aisProvider": "openwaters" is still accepted.
function resolveAISProviderIds(keys) {
  let requested = keys.aisProviders !== undefined && keys.aisProviders !== null && keys.aisProviders !== ''
    ? keys.aisProviders
    : keys.aisProvider;
  if (requested === undefined || requested === null || requested === '') return [DEFAULT_AIS_PROVIDER];
  if (!Array.isArray(requested)) requested = [requested];
  const ids = [];
  for (const candidate of requested) {
    if (typeof candidate === 'string' && Object.prototype.hasOwnProperty.call(AIS_PROVIDERS, candidate)) {
      if (!ids.includes(candidate)) ids.push(candidate);
      continue;
    }
    const label = sanitizeLogInput(String(candidate));
    if (!warnedProviders.has(label)) {
      warnedProviders.add(label);
      if (typeof candidate === 'string' && Object.prototype.hasOwnProperty.call(RETIRED_AIS_PROVIDERS, candidate)) {
        console.warn(`AIS provider "${label}" in config is retired (${RETIRED_AIS_PROVIDERS[candidate]}), ignoring: remove it from aisProviders`);
      } else {
        console.warn(`Unknown AIS provider "${label}" in config, ignoring`);
      }
    }
  }
  if (ids.length === 0) return [DEFAULT_AIS_PROVIDER];
  return ids;
}

function getProviderKey(keys, providerId) {
  return keys[providerId]?.primary?.key || keys[providerId]?.backup?.key;
}

// Get the configured providers with their ids, names, URLs and API keys
async function getActiveAISProviders() {
  const keys = await loadApiKeys();
  return resolveAISProviderIds(keys).map(id => ({ id, ...AIS_PROVIDERS[id], apiKey: getProviderKey(keys, id) }));
}
// Get Marinesia API key
async function getMarinesiaKey() {
  const keys = await loadApiKeys();
  return keys.marinesia?.apiKey || process.env.MARINESIA_API_KEY;
}







// Validate user API key
async function validateUserApiKey(providedKey) {
  if (!providedKey) return { valid: false, reason: 'No API key provided' };
  
  const keys = await loadApiKeys();
  
  if (keys._publicMode) {
    return { valid: true, keyName: 'public', rateLimit: null };
  }
  
  const userKeys = keys.users || {};
  
  for (const [keyName, keyConfig] of Object.entries(userKeys)) {
    if (keyConfig.enabled && keyConfig.key === providedKey) {
      return { valid: true, keyName, rateLimit: keyConfig.rateLimit };
    }
  }
  
  return { valid: false, reason: 'Invalid API key' };
}

// Cache cleanup to prevent memory issues
function cleanupCaches() {
  // Clean up rate limit cache
  if (rateLimitCache.size > MAX_RATE_LIMIT_CACHE_SIZE) {
    const entries = Array.from(rateLimitCache.entries());
    entries.sort((a, b) => Math.max(...b[1]) - Math.max(...a[1]));
    rateLimitCache.clear();
    entries.slice(0, MAX_RATE_LIMIT_CACHE_SIZE / 2).forEach(([k, v]) => rateLimitCache.set(k, v));
  }
  
  // Clean up vessel cache if too large
  if (vesselCache.size > MAX_VESSEL_CACHE_SIZE) {
    const entries = Array.from(vesselCache.entries());
    entries.sort((a, b) => b[1].lastUpdate - a[1].lastUpdate);
    vesselCache.clear();
    entries.slice(0, MAX_VESSEL_CACHE_SIZE * 0.8).forEach(([k, v]) => vesselCache.set(k, v));
  }
}

// Rate limiting
function checkRateLimit(identifier, limit = RATE_LIMIT_PER_MINUTE) {
  const key = `rate_${identifier}`;
  const now = Date.now();
  const windowStart = now - 60000; // 1 minute window
  
  let requests = rateLimitCache.get(key) || [];
  requests = requests.filter(time => time > windowStart);
  
  if (requests.length >= limit) {
    return { allowed: false, message: `Rate limit exceeded (${limit}/min)` };
  }
  
  requests.push(now);
  rateLimitCache.set(key, requests);
  return { allowed: true };
}

// Load cache from disk
function loadCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const data = fs.readFileSync(CACHE_FILE, 'utf8');
      const cached = JSON.parse(data);
      let filtered = 0;
      for (const [mmsi, vessel] of Object.entries(cached)) {
        const mmsiNum = parseInt(mmsi);
        if (!isValidMMSI(mmsiNum)) { filtered++; continue; }
        vessel.lastUpdate = new Date(vessel.lastUpdate);
        vesselCache.set(mmsiNum, vessel);
      }
      
      console.log(`Loaded ${vesselCache.size} vessels from cache${filtered ? ` (filtered ${filtered} invalid MMSIs)` : ''}`);
    }
  } catch (error) {
    if (error.code === 'ENOENT') {
      console.info('Cache file does not exist, starting with empty cache');
    } else if (error instanceof SyntaxError) {
      console.error('Cache file contains invalid JSON:', sanitizeLogInput(error.message));
    } else {
      console.error('Failed to load cache:', sanitizeLogInput(error.message));
    }
  }
}

// Save cache to disk
function saveCache() {
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    const cacheObj = Object.fromEntries(vesselCache);
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cacheObj));
    if (DEBUG) console.log(`Saved ${vesselCache.size} vessels to cache`);
  } catch (error) {
    console.warn('Failed to save cache:', sanitizeLogInput(error.message || ''));
  }
}

// Track whether static identity has changed since the last flush, so we can
// persist promptly when a new name is learned without writing on every message.
let staticIdentityDirty = false;

// Load long-lived static identity store from disk
function loadStaticIdentity() {
  try {
    if (fs.existsSync(STATIC_IDENTITY_FILE)) {
      const data = fs.readFileSync(STATIC_IDENTITY_FILE, 'utf8');
      const stored = JSON.parse(data);
      const cutoff = Date.now() - STATIC_IDENTITY_TTL;
      let filtered = 0;
      for (const [mmsi, identity] of Object.entries(stored)) {
        const mmsiNum = parseInt(mmsi);
        if (!isValidMMSI(mmsiNum)) { filtered++; continue; }
        // Drop entries not seen within the identity TTL
        if (identity.lastLearned && identity.lastLearned < cutoff) { filtered++; continue; }
        staticIdentityCache.set(mmsiNum, identity);
      }
      console.log(`Loaded ${staticIdentityCache.size} vessel identities from store${filtered ? ` (filtered ${filtered})` : ''}`);
    }
  } catch (error) {
    if (error.code === 'ENOENT') {
      console.info('Static identity store does not exist, starting empty');
    } else if (error instanceof SyntaxError) {
      console.error('Static identity store contains invalid JSON:', sanitizeLogInput(error.message));
    } else {
      console.error('Failed to load static identity store:', sanitizeLogInput(error.message || ''));
    }
  }
}

// Save long-lived static identity store to disk
function saveStaticIdentity() {
  if (!staticIdentityDirty) return;
  try {
    fs.mkdirSync(path.dirname(STATIC_IDENTITY_FILE), { recursive: true });
    const obj = Object.fromEntries(staticIdentityCache);
    fs.writeFileSync(STATIC_IDENTITY_FILE, JSON.stringify(obj));
    staticIdentityDirty = false;
    if (DEBUG) console.log(`Saved ${staticIdentityCache.size} vessel identities to store`);
  } catch (error) {
    console.warn('Failed to save static identity store:', sanitizeLogInput(error.message || ''));
  }
}

// Bound the static identity store, evicting the least-recently-learned entries.
function enforceStaticIdentityLimit() {
  if (staticIdentityCache.size <= MAX_STATIC_IDENTITY_CACHE_SIZE) return;
  const entries = Array.from(staticIdentityCache.entries());
  entries.sort((a, b) => (b[1].lastLearned || 0) - (a[1].lastLearned || 0));
  staticIdentityCache.clear();
  entries.slice(0, Math.floor(MAX_STATIC_IDENTITY_CACHE_SIZE * 0.8))
    .forEach(([k, v]) => staticIdentityCache.set(k, v));
}

// Record any newly-learned static identity fields for an MMSI. Only fills fields
// that are actually present (non-empty), never clears an existing value.
// Returns true if the stored identity changed.
function recordStaticIdentity(mmsi, fields, source) {
  if (!mmsi) return false;
  const existing = staticIdentityCache.get(mmsi) || {};
  let changed = false;

  if (fields.NAME && fields.NAME !== existing.NAME) { existing.NAME = fields.NAME; changed = true; }
  if (fields.CALLSIGN && fields.CALLSIGN !== existing.CALLSIGN) { existing.CALLSIGN = fields.CALLSIGN; changed = true; }
  if ((fields.TYPE !== null && fields.TYPE !== undefined && fields.TYPE !== 0) && fields.TYPE !== existing.TYPE) { existing.TYPE = fields.TYPE; changed = true; }
  if (fields.IMO && fields.IMO !== existing.IMO) { existing.IMO = fields.IMO; changed = true; }
  // Transponder class. Only Class B is stored, because a Class A style report is not proof of Class A
  // (feeds that relay data without the raw AIS message report Class B vessels that way).
  let classChanged = false;
  if (fields.CLASS === 'B' && existing.CLASS !== 'B') { existing.CLASS = 'B'; classChanged = true; }
  if (fields.A && fields.A !== existing.A) { existing.A = fields.A; changed = true; }
  if (fields.B && fields.B !== existing.B) { existing.B = fields.B; changed = true; }
  if (fields.C && fields.C !== existing.C) { existing.C = fields.C; changed = true; }
  if (fields.D && fields.D !== existing.D) { existing.D = fields.D; changed = true; }

  if (changed || classChanged) {
    // The source describes where the name/identity came from; a class-only update must not change it
    if (changed) existing.source = source || existing.source || null;
    existing.lastLearned = Date.now();
    staticIdentityCache.set(mmsi, existing);
    staticIdentityDirty = true;
    enforceStaticIdentityLimit();
  }
  return changed;
}

// Apply stored static identity onto a vessel record, filling only missing fields.
// Used when a vessel is (re)created so a previously-learned name is restored.
function applyStaticIdentity(vessel) {
  const identity = staticIdentityCache.get(vessel.MMSI);
  if (!identity) return;
  if (identity.CLASS === 'B') vessel._classB = true;
  if (!vessel.NAME && identity.NAME) {
    vessel.NAME = identity.NAME;
    vessel._nameSource = identity.source || 'identity-cache';
  }
  if (!vessel.CALLSIGN && identity.CALLSIGN) vessel.CALLSIGN = identity.CALLSIGN;
  if ((vessel.TYPE === null || vessel.TYPE === 0) && identity.TYPE !== null && identity.TYPE !== undefined) vessel.TYPE = identity.TYPE;
  if (!vessel.IMO && identity.IMO) vessel.IMO = identity.IMO;
  if ((vessel.A === null || vessel.A === 0) && identity.A) { vessel.A = identity.A; vessel.B = identity.B; }
  if ((vessel.C === null || vessel.C === 0) && identity.C) { vessel.C = identity.C; vessel.D = identity.D; }
}

// Per-provider connection state. Providers run side by side; each has its own
// WebSocket, ping timer and reconnect backoff.
const providerConnections = new Map(); // providerId -> connection record
const MAX_RECONNECT_ATTEMPTS = 10;
const BASE_RECONNECT_DELAY = 1000;
const PROVIDER_RECONCILE_INTERVAL = 300000; // 5 minutes
// A provider that closes with 1008 (authentication / key rejected) is retried with a growing delay
// instead of being abandoned, because a rejection can be temporary (an upstream hiccup, or too many
// concurrent connections on one key during a rolling deployment). Retries are made by the reconcile
// loop, so the real delay is rounded up to a multiple of PROVIDER_RECONCILE_INTERVAL.
const AUTH_RETRY_BASE_MS = 10 * 60 * 1000; // first retry after 10 minutes
const AUTH_RETRY_MAX_MS = 60 * 60 * 1000; // never wait more than an hour between attempts

// Delay before the next attempt after `failures` consecutive authentication failures (1 = first).
function authRetryDelayMs(failures) {
  const n = Math.max(1, failures);
  return Math.min(AUTH_RETRY_BASE_MS * Math.pow(2, n - 1), AUTH_RETRY_MAX_MS);
}

// Should an auth-failed provider be reconnected now? Yes when its key changed, or when the retry delay has passed.
function shouldRetryAuthFailed(rec, apiKey, now) {
  if ((apiKey || null) !== rec.lastKey) return { retry: true, reason: 'key changed' };
  if (rec.failedAt && now - rec.failedAt >= authRetryDelayMs(rec.authFailures)) return { retry: true, reason: 'retry delay passed' };
  return { retry: false };
}
const PROVIDER_ACTIVITY_TTL = 6 * 3600000; // fixed 6 hours so provider comparisons can use windows up to 360 minutes, independent of the vessel retention

// Per-source delivery statistics, used to compare providers. A "source" is an
// upstream provider id, or "upload" for client-uploaded JSONAIS.
const providerStats = new Map(); // sourceId -> stats

function getProviderStats(sourceId) {
  let stats = providerStats.get(sourceId);
  if (!stats) {
    stats = {
      startedAt: Date.now(),
      messages: 0,
      messagesByType: {},
      positionAccepted: 0,
      positionStale: 0,
      lastMessageAt: null,
      mmsiSeen: new Map() // mmsi -> { last: ms, named: boolean }
    };
    providerStats.set(sourceId, stats);
  }
  return stats;
}

function recordProviderMessage(sourceId, mmsi, messageType, hasName) {
  const stats = getProviderStats(sourceId);
  const now = Date.now();
  stats.messages++;
  stats.messagesByType[messageType] = (stats.messagesByType[messageType] || 0) + 1;
  stats.lastMessageAt = now;
  const entry = stats.mmsiSeen.get(mmsi);
  if (entry) {
    entry.last = now;
    if (hasName) entry.named = true;
  } else {
    stats.mmsiSeen.set(mmsi, { last: now, named: !!hasName });
  }
}

function pruneProviderStats() {
  const cutoff = Date.now() - PROVIDER_ACTIVITY_TTL;
  for (const stats of providerStats.values()) {
    for (const [mmsi, entry] of stats.mmsiSeen) {
      if (entry.last < cutoff) stats.mmsiSeen.delete(mmsi);
    }
  }
}
setInterval(pruneProviderStats, 3600000);

// Summarise delivery per source over a window (default 1 hour)
function getProviderStatsSummary(windowMs = 3600000) {
  const cutoff = Date.now() - windowMs;
  const recent = new Map(); // sourceId -> Set of MMSIs
  for (const [sourceId, stats] of providerStats) {
    const set = new Set();
    for (const [mmsi, entry] of stats.mmsiSeen) if (entry.last >= cutoff) set.add(mmsi);
    recent.set(sourceId, set);
  }
  const summary = {};
  for (const [sourceId, stats] of providerStats) {
    const mine = recent.get(sourceId);
    let exclusive = 0;
    let named = 0;
    for (const mmsi of mine) {
      let seenElsewhere = false;
      for (const [otherId, otherSet] of recent) {
        if (otherId !== sourceId && otherSet.has(mmsi)) { seenElsewhere = true; break; }
      }
      if (!seenElsewhere) exclusive++;
      if (stats.mmsiSeen.get(mmsi)?.named) named++;
    }
    const uptimeMin = Math.max((Date.now() - stats.startedAt) / 60000, 1 / 60);
    summary[sourceId] = {
      messagesTotal: stats.messages,
      messagesPerMinute: Math.round((stats.messages / uptimeMin) * 10) / 10,
      messagesByType: stats.messagesByType,
      uniqueVessels: mine.size,
      exclusiveVessels: exclusive,
      namedVessels: named,
      positionUpdatesAccepted: stats.positionAccepted,
      positionUpdatesStale: stats.positionStale,
      lastMessageAt: stats.lastMessageAt ? new Date(stats.lastMessageAt).toISOString() : null,
      windowMinutes: Math.round(windowMs / 60000)
    };
  }
  return summary;
}

function getConnectionRecord(providerId) {
  let rec = providerConnections.get(providerId);
  if (!rec) {
    rec = {
      id: providerId,
      ws: null,
      pingInterval: null,
      reconnectTimer: null,
      reconnectAttempts: 0,
      generation: 0, // bumps on every (re)connect so stale events from a replaced socket are ignored
      state: 'idle', // idle | connecting | connected | reconnecting | auth-failed | stopped
      lastKey: null,
      connectedAt: null,
      lastCloseCode: null,
      lastCloseReason: null,
      lastError: null, // last {"error": ...} frame the provider sent, to explain a rejection
      authFailures: 0, // consecutive 1008 closes; reset when real AIS data arrives
      failedAt: null // when the latest 1008 close happened
    };
    providerConnections.set(providerId, rec);
  }
  return rec;
}

function teardownConnection(rec, closeCode, closeReason) {
  if (rec.reconnectTimer) { clearTimeout(rec.reconnectTimer); rec.reconnectTimer = null; }
  if (rec.pingInterval) { clearInterval(rec.pingInterval); rec.pingInterval = null; }
  if (rec.ws) {
    const ws = rec.ws;
    rec.ws = null;
    rec.generation++;
    ws.removeAllListeners();
    ws.on('error', () => {}); // a socket closed mid-handshake emits an error
    try { ws.close(closeCode, closeReason); } catch (e) { /* already closed */ }
  }
}

// Connect one provider's WebSocket (Open Waters)
async function connectProvider(providerId) {
  const rec = getConnectionRecord(providerId);
  rec.reconnectTimer = null;
  const providers = await getActiveAISProviders();
  const provider = providers.find(p => p.id === providerId);
  if (!provider) {
    // Removed from config since this attempt was scheduled
    teardownConnection(rec);
    providerConnections.delete(providerId);
    return;
  }
  const apiKey = provider.apiKey;
  rec.lastKey = apiKey || null;
  if (!apiKey) {
    console.error(`No ${provider.name} API key available`);
    rec.state = 'reconnecting';
    rec.reconnectTimer = setTimeout(() => connectProvider(providerId), 30000); // Retry in 30 seconds
    return;
  }

  // Close existing connection if any
  teardownConnection(rec);
  rec.state = 'connecting';
  const generation = ++rec.generation;

  const boundingBox = [[-48.0, 166.0], [-34.0, 179.0]]; // NZ region

  const subscriptionMessage = {
    APIKey: apiKey,
    BoundingBoxes: [boundingBox],
    FilterMessageTypes: ["PositionReport", "ShipStaticData", "StandardClassBPositionReport", "ExtendedClassBPositionReport", "StaticDataReport", "AidsToNavigationReport"]
  };

  const ws = new WebSocket(provider.url);
  rec.ws = ws;
  const isCurrent = () => rec.generation === generation;

  ws.on('open', () => {
    if (!isCurrent()) return;
    console.log(`Connected to ${provider.name}`);
    rec.reconnectAttempts = 0;
    rec.state = 'connected';
    rec.connectedAt = Date.now();
    ws.send(JSON.stringify(subscriptionMessage));

    // Set up ping interval to keep connection alive
    rec.pingInterval = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, 30000); // Ping every 30 seconds
  });

  ws.on('message', (data) => {
    if (!isCurrent()) return;
    try {
      const message = JSON.parse(data.toString());
      // Providers send control frames (e.g. SubscriptionConfirmation, {"error": ...}) without AIS payloads
      if (message.error) {
        rec.lastError = sanitizeLogInput(String(message.error)).slice(0, 200);
        console.warn(`${provider.name} error frame:`, rec.lastError);
        return;
      }
      if (message.MetaData && rec.authFailures) rec.authFailures = 0; // real data: the key works
      processAISMessage(message, providerId);
    } catch (error) {
      if (error instanceof SyntaxError) {
        console.warn(`Invalid JSON in ${provider.name} message:`, sanitizeLogInput(error.message || ''));
      } else {
        console.warn(`Failed to process ${provider.name} message:`, sanitizeLogInput(error.message || ''));
      }
      if (DEBUG) console.warn('Raw data:', sanitizeLogInput(data.toString().substring(0, 200)));
    }
  });

  ws.on('ping', () => {
    if (isCurrent() && ws.readyState === WebSocket.OPEN) ws.pong();
  });

  ws.on('pong', () => {
    if (DEBUG) console.log(`Received pong from ${provider.name}`);
  });

  ws.on('error', (error) => {
    if (!isCurrent()) return;
    console.error(`${provider.name} WebSocket error:`, sanitizeLogInput(String(error.message || error)));
    scheduleReconnect(providerId);
  });

  ws.on('close', (code, reason) => {
    if (!isCurrent()) return;
    console.log(`${provider.name} WebSocket connection closed (code: ${code}, reason: ${sanitizeLogInput(String(reason || 'unknown'))})`);
    rec.lastCloseCode = code;
    rec.lastCloseReason = sanitizeLogInput(String(reason || '')).slice(0, 200) || null;

    if (rec.pingInterval) {
      clearInterval(rec.pingInterval);
      rec.pingInterval = null;
    }

    // A normal closure (1000) is picked up again by the next reconcile. An authentication error
    // (1008) is retried with a growing delay, see shouldRetryAuthFailed().
    if (code === 1000 || code === 1008) {
      if (code === 1008) {
        rec.authFailures++;
        rec.failedAt = Date.now();
        console.log(`${provider.name} connection rejected (auth failure #${rec.authFailures}), retrying in about ${Math.round(authRetryDelayMs(rec.authFailures) / 60000)} minutes`);
        rec.state = 'auth-failed';
      } else {
        console.log(`${provider.name} connection closed normally, will reconnect on the next provider check`);
        rec.state = 'stopped';
      }
      return;
    }

    scheduleReconnect(providerId);
  });
}

// Schedule reconnection with exponential backoff (per provider)
function scheduleReconnect(providerId) {
  const rec = getConnectionRecord(providerId);
  if (rec.reconnectTimer) return; // an attempt is already pending (error + close both fire)
  if (rec.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
    console.error(`${providerId}: max reconnection attempts (${MAX_RECONNECT_ATTEMPTS}) reached. Stopping reconnection until the next provider check.`);
    rec.state = 'stopped';
    return;
  }

  const delay = Math.min(BASE_RECONNECT_DELAY * Math.pow(2, rec.reconnectAttempts), 60000); // Max 1 minute
  rec.reconnectAttempts++;
  rec.state = 'reconnecting';

  console.log(`${providerId}: reconnecting in ${delay}ms (attempt ${rec.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);
  rec.reconnectTimer = setTimeout(() => connectProvider(providerId), delay);
}

// Start, stop or restart provider connections so they match the S3 config.
// Runs at startup and every few minutes, so a change to "aisProviders" takes
// effect without a restart (subject to the 1 hour config cache).
let reconcileInProgress = false;
async function reconcileProviders() {
  if (reconcileInProgress) return;
  reconcileInProgress = true;
  try {
    const desired = await getActiveAISProviders();
    const desiredIds = new Set(desired.map(p => p.id));

    for (const [id, rec] of providerConnections) {
      if (!desiredIds.has(id)) {
        console.log(`AIS provider ${id} removed from config, disconnecting`);
        teardownConnection(rec, 1000, 'Provider disabled');
        providerConnections.delete(id);
      }
    }

    for (const provider of desired) {
      const rec = providerConnections.get(provider.id);
      if (!rec) {
        console.log(`AIS provider ${provider.id} enabled, connecting`);
        connectProvider(provider.id);
      } else if (rec.state === 'stopped') {
        rec.reconnectAttempts = 0;
        connectProvider(provider.id);
      } else if (rec.state === 'auth-failed') {
        const decision = shouldRetryAuthFailed(rec, provider.apiKey, Date.now());
        if (decision.retry) {
          console.log(`AIS provider ${provider.id} was rejected earlier, reconnecting (${decision.reason})`);
          rec.reconnectAttempts = 0;
          connectProvider(provider.id);
        }
      }
    }
  } catch (error) {
    console.warn('Provider reconcile failed:', sanitizeLogInput(String(error.message || error)));
  } finally {
    reconcileInProgress = false;
  }
}

function closeAllProviderConnections(code, reason) {
  for (const rec of providerConnections.values()) teardownConnection(rec, code, reason);
}

// Names that providers include in MetaData.ShipName. Trimmed, with AIS padding
// ('@') removed. Returns '' when there is no usable name.
function cleanShipName(name) {
  if (typeof name !== 'string') return '';
  return name.replace(/[@\u0000]+/g, ' ').trim().slice(0, 120);
}

// Fill a missing vessel name from the provider's MetaData.ShipName. Never
// overrides a name we already have (AIS static data, Marinesia or the identity store).
function applyMetadataName(vessel, message) {
  if (vessel.NAME) return false;
  const name = cleanShipName(message.MetaData?.ShipName);
  if (!name) return false;
  vessel.NAME = name;
  vessel._nameSource = 'ais-metadata';
  recordStaticIdentity(vessel.MMSI, { NAME: name }, 'ais-metadata');
  return true;
}


const CLASS_B_POSITION_TYPES = new Set(['StandardClassBPositionReport', 'ExtendedClassBPositionReport']);
// Message types only a Class B transponder sends: position reports 18/19 and static data report 24
const CLASS_B_EVIDENCE_TYPES = new Set(['StandardClassBPositionReport', 'ExtendedClassBPositionReport', 'StaticDataReport']);

// A vessel known to be Class B keeps a Class B type whatever the latest message looked like
function enforceClassBType(vessel, previousClassBType) {
  // Class B has no navigational status (an earlier Class A style report only carried a placeholder)
  if (vessel._classB && vessel._messageType !== 'AidsToNavigationReport') vessel.NAVSTAT = null;
  if (vessel._classB && !CLASS_B_POSITION_TYPES.has(vessel._messageType) && vessel._messageType !== 'AidsToNavigationReport') {
    vessel._messageType = previousClassBType || 'StandardClassBPositionReport';
  }
}

// Does this message carry a vessel name (static data, or the provider's MetaData.ShipName)?
function messageHasName(message) {
  const m = message.Message || {};
  return !!(
    cleanShipName(message.MetaData?.ShipName) ||
    m.ShipStaticData?.Name?.trim() ||
    m.StaticDataReport?.Name?.trim() ||
    m.AidsToNavigationReport?.Name?.trim()
  );
}

// Record which source (provider id, or "upload") has delivered this vessel
function tagVesselSource(vessel, source, accepted) {
  if (!Array.isArray(vessel._providers)) vessel._providers = [];
  if (!vessel._providers.includes(source)) vessel._providers.push(source);
  if (accepted) vessel._lastProvider = source;
}

// source: upstream provider id ("openwaters") or "upload" for client uploads
function processAISMessage(message, source = 'unknown') {
  try {
    // Validate message structure
    if (!message.MetaData?.MMSI || !message.MessageType || !message.Message) {
      if (DEBUG) console.warn('Invalid message structure:', message);
      return;
    }
    
    const mmsi = message.MetaData.MMSI;
    const messageType = message.MessageType;
    
    // Validate MMSI against ITU MID assignments
    if (!isValidMMSI(mmsi)) {
      if (DEBUG) console.warn(`Rejected invalid MMSI ${mmsi} (unassigned MID)`);
      return;
    }
    
    // Validate coordinates
    const lat = message.MetaData.latitude;
    const lon = message.MetaData.longitude;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      if (DEBUG) console.warn(`Invalid coordinates for MMSI ${mmsi}: ${lat}, ${lon}`);
      return;
    }
    
    const existingVessel = vesselCache.get(mmsi);
    let vessel = existingVessel || {
      MMSI: mmsi,
      NAME: '',
      CALLSIGN: '',
      DEST: '',
      TYPE: null,
      IMO: null,
      DRAUGHT: null,
      A: null,
      B: null,
      C: null,
      D: null,
      ETA: null,
      // Internal fields (not exposed in AISHub API)
      _rateOfTurn: null,
      _positionAccuracy: null,
      _timestamp: null,
      _aisVersion: null,
      _fixType: null,
      _valid: null,
      _messageType: null,
      _nameSource: null, // 'ais' | 'ais-metadata' | 'openwaters' | 'marinesia' | 'identity-cache' | null
      _providers: [], // sources that have delivered this vessel (provider ids, "upload")
      _lastProvider: null, // source of the most recent accepted update
      _classB: false, // true once any Class B message (18, 19, 24) has been seen for this MMSI
      _posTimeMs: null // provider timestamp (ms) of the newest accepted update
    };

    // For a freshly-created record, restore any static identity (name, callsign,
    // type, dimensions) learned previously so it survives position-TTL eviction.
    if (!existingVessel) {
      applyStaticIdentity(vessel);
    }

    // With several providers running, the same vessel arrives from more than one
    // of them and messages can arrive out of order. Never let an older report
    // overwrite the position of a newer one.
    const msgTime = new Date(message.MetaData.time_utc);
    const msgTimeMs = msgTime.getTime();
    const isStale = !!existingVessel && Number.isFinite(msgTimeMs) && Number.isFinite(existingVessel._posTimeMs) && msgTimeMs < existingVessel._posTimeMs;
    const hasPositionPayload = !!(message.Message.PositionReport || message.Message.StandardClassBPositionReport ||
      message.Message.ExtendedClassBPositionReport || message.Message.AidsToNavigationReport);
    // Class B is sticky. Some providers (Open Waters, for data relayed through aggregators) send Class B
    // vessels as Class A PositionReport messages with placeholder values, so the latest message type
    // alone would flip a vessel between A and B depending on which provider reported last.
    if (!vessel._classB && (CLASS_B_EVIDENCE_TYPES.has(messageType) || CLASS_B_POSITION_TYPES.has(vessel._messageType))) {
      vessel._classB = true;
      recordStaticIdentity(mmsi, { CLASS: 'B' });
    }
    recordProviderMessage(source, mmsi, messageType, messageHasName(message));
    if (isStale && hasPositionPayload) {
      getProviderStats(source).positionStale++;
      tagVesselSource(vessel, source, false);
      enforceClassBType(vessel, null);
      applyMetadataName(vessel, message);
      return;
    }
    if (hasPositionPayload) getProviderStats(source).positionAccepted++;
    tagVesselSource(vessel, source, true);
    
    // Update common fields
    vessel.MMSI = mmsi;
    if (!isStale) {
      vessel.TIME = msgTime.toISOString().replace('T', ' ').replace('Z', ' UTC');
      vessel.LONGITUDE = lon;
      vessel.LATITUDE = lat;
      vessel._posTimeMs = msgTimeMs;
    }
    vessel.lastUpdate = new Date();
    // Only update _messageType for position/nav reports (used for vessel classification)
    // Static data messages should not change the vessel's class category
    const previousClassBType = CLASS_B_POSITION_TYPES.has(vessel._messageType) ? vessel._messageType : null;
    if (['PositionReport', 'StandardClassBPositionReport', 'ExtendedClassBPositionReport', 'AidsToNavigationReport'].includes(messageType)) {
      vessel._messageType = messageType;
    } else if (!vessel._messageType) {
      vessel._messageType = messageType;
    }
    enforceClassBType(vessel, previousClassBType);
    
    // Process position reports (Class A)
    if (message.Message.PositionReport) {
      const pos = message.Message.PositionReport;
      
      // Validate message if Valid field exists
      if (pos.Valid !== undefined && !pos.Valid) {
        if (DEBUG) console.warn(`Invalid position report for MMSI ${mmsi}`);
        return;
      }
      
      vessel.COG = pos.Cog;
      vessel.SOG = pos.Sog;
      vessel.HEADING = pos.TrueHeading;
      // Class B has no navigational status; a relayed Class A style report carries only a placeholder
      vessel.NAVSTAT = vessel._classB ? null : pos.NavigationalStatus;
      
      // Store additional internal fields
      vessel._rateOfTurn = pos.RateOfTurn;
      vessel._positionAccuracy = pos.PositionAccuracy;
      vessel._timestamp = pos.Timestamp;
      vessel._valid = pos.Valid;
    }
    
    // Process Class B position reports
    if (message.Message.StandardClassBPositionReport || message.Message.ExtendedClassBPositionReport) {
      const pos = message.Message.StandardClassBPositionReport || message.Message.ExtendedClassBPositionReport;
      
      // Validate message if Valid field exists
      if (pos.Valid !== undefined && !pos.Valid) {
        if (DEBUG) console.warn(`Invalid Class B position report for MMSI ${mmsi}`);
        return;
      }
      
      vessel.COG = pos.Cog;
      vessel.SOG = pos.Sog;
      vessel.HEADING = pos.TrueHeading;
      // Class B vessels don't have NavigationalStatus, set to null
      vessel.NAVSTAT = null;
      
      // Store additional internal fields
      vessel._positionAccuracy = pos.PositionAccuracy;
      vessel._timestamp = pos.Timestamp;
      vessel._valid = pos.Valid;
    }
    
    // Process static data
    if (message.Message.ShipStaticData) {
      const static_data = message.Message.ShipStaticData;
      
      // Validate message if Valid field exists
      if (static_data.Valid !== undefined && !static_data.Valid) {
        if (DEBUG) console.warn(`Invalid static data for MMSI ${mmsi}`);
        return;
      }
      
      if (static_data.CallSign) vessel.CALLSIGN = static_data.CallSign.trim();
      if (static_data.Destination) vessel.DEST = static_data.Destination.trim();
      if (static_data.Type !== undefined) vessel.TYPE = static_data.Type;
      if (static_data.ImoNumber !== undefined) vessel.IMO = static_data.ImoNumber;
      if (static_data.MaximumStaticDraught !== undefined) vessel.DRAUGHT = static_data.MaximumStaticDraught;
      
      if (static_data.Name) {
        vessel.NAME = static_data.Name.trim();
        vessel._nameSource = 'ais';
        console.log(`📡 Received Class A name from AIS for MMSI ${mmsi}: "${sanitizeLogInput(String(static_data.Name.trim()))}"`);
      }
      
      if (static_data.Dimension) {
        if (static_data.Dimension.A !== undefined) vessel.A = static_data.Dimension.A;
        if (static_data.Dimension.B !== undefined) vessel.B = static_data.Dimension.B;
        if (static_data.Dimension.C !== undefined) vessel.C = static_data.Dimension.C;
        if (static_data.Dimension.D !== undefined) vessel.D = static_data.Dimension.D;
      }
      
      if (static_data.Eta) {
        const eta = static_data.Eta;
        const month = eta.Month?.toString().padStart(2, '0') || '00';
        const day = eta.Day?.toString().padStart(2, '0') || '00';
        const hour = eta.Hour?.toString().padStart(2, '0') || '00';
        const minute = eta.Minute?.toString().padStart(2, '0') || '00';
        vessel.ETA = `${month}/${day} ${hour}:${minute}`;
      }
      
      // Store additional internal fields
      vessel._aisVersion = static_data.AisVersion;
      vessel._fixType = static_data.FixType;
      vessel._valid = static_data.Valid;

      // Persist static identity so it survives position-TTL eviction
      recordStaticIdentity(mmsi, {
        NAME: vessel.NAME, CALLSIGN: vessel.CALLSIGN, TYPE: vessel.TYPE, IMO: vessel.IMO,
        A: vessel.A, B: vessel.B, C: vessel.C, D: vessel.D
      }, 'ais');
    }
    
    // Process Class B static data (Message Type 24)
    if (message.Message.StaticDataReport) {
      const static_data = message.Message.StaticDataReport;
      
      // Validate message if Valid field exists
      if (static_data.Valid !== undefined && !static_data.Valid) {
        if (DEBUG) console.warn(`Invalid Class B static data for MMSI ${mmsi}`);
        return;
      }
      
      // Message Type 24A contains name and call sign
      if (static_data.PartNumber === 0) {
        if (static_data.Name) {
          vessel.NAME = static_data.Name.trim();
          vessel._nameSource = 'ais';
          console.log(`📡 Received Class B name from AIS for MMSI ${mmsi}: "${sanitizeLogInput(String(static_data.Name.trim()))}"`);
        }
        if (static_data.CallSign) {
          vessel.CALLSIGN = static_data.CallSign.trim();
        }
      }
      
      // Message Type 24B contains type and dimensions
      if (static_data.PartNumber === 1) {
        if (static_data.Type !== undefined) {
          vessel.TYPE = static_data.Type;
          console.log(`📡 Received Class B type from AIS for MMSI ${mmsi}: ${static_data.Type}`);
        }
        
        if (static_data.Dimension) {
          if (static_data.Dimension.A !== undefined) vessel.A = static_data.Dimension.A;
          if (static_data.Dimension.B !== undefined) vessel.B = static_data.Dimension.B;
          if (static_data.Dimension.C !== undefined) vessel.C = static_data.Dimension.C;
          if (static_data.Dimension.D !== undefined) vessel.D = static_data.Dimension.D;
        }
      }
      
      // Store additional internal fields
      vessel._valid = static_data.Valid;

      // Persist static identity so it survives position-TTL eviction
      recordStaticIdentity(mmsi, {
        NAME: vessel.NAME, CALLSIGN: vessel.CALLSIGN, TYPE: vessel.TYPE, IMO: vessel.IMO,
        A: vessel.A, B: vessel.B, C: vessel.C, D: vessel.D
      }, 'ais');
    }
    
    // Process navigation aids
    if (message.Message.AidsToNavigationReport) {
      const nav_aid = message.Message.AidsToNavigationReport;
      
      // Validate message if Valid field exists
      if (nav_aid.Valid !== undefined && !nav_aid.Valid) {
        if (DEBUG) console.warn(`Invalid navigation aid for MMSI ${mmsi}`);
        return;
      }
      
      if (nav_aid.Name) {
        vessel.NAME = nav_aid.Name.trim();
        vessel._nameSource = 'ais';
      }
      if (nav_aid.Type !== undefined) vessel.TYPE = nav_aid.Type;
      
      // Navigation aids don't move, so set movement fields to null/zero
      vessel.COG = null;
      vessel.SOG = 0;
      vessel.HEADING = null;
      vessel.NAVSTAT = null;
      
      if (nav_aid.Dimension) {
        if (nav_aid.Dimension.A !== undefined) vessel.A = nav_aid.Dimension.A;
        if (nav_aid.Dimension.B !== undefined) vessel.B = nav_aid.Dimension.B;
        if (nav_aid.Dimension.C !== undefined) vessel.C = nav_aid.Dimension.C;
        if (nav_aid.Dimension.D !== undefined) vessel.D = nav_aid.Dimension.D;
      }
      
      // Store additional internal fields
      vessel._positionAccuracy = nav_aid.PositionAccuracy;
      vessel._timestamp = nav_aid.Timestamp;
      vessel._valid = nav_aid.Valid;

      // Persist static identity so it survives position-TTL eviction
      recordStaticIdentity(mmsi, {
        NAME: vessel.NAME, TYPE: vessel.TYPE,
        A: vessel.A, B: vessel.B, C: vessel.C, D: vessel.D
      }, 'ais');
    }
    
    // Providers include the vessel name in MetaData.ShipName on most messages,
    // including Class B position reports that carry no name of their own.
    applyMetadataName(vessel, message);

    vesselCache.set(mmsi, vessel);
    
    // Enrich from Open Waters /v1/vessels data first; Marinesia only fills what is still missing
    const openWatersVessel = openWatersCache.get(mmsi);
    if (openWatersVessel) {
      applyOpenWatersRecord(vessel, openWatersVessel);
      recordStaticIdentity(mmsi, {
        NAME: vessel.NAME, CALLSIGN: vessel.CALLSIGN, TYPE: vessel.TYPE, IMO: vessel.IMO,
        A: vessel.A, B: vessel.B, C: vessel.C, D: vessel.D
      }, vessel._nameSource || 'openwaters');
    }
    // Enrich from Marinesia data if available
    const marinesiaVessel = marinesiaCache.get(mmsi);
    if (marinesiaVessel) {
      if (!vessel.NAME && marinesiaVessel.name) {
        vessel.NAME = marinesiaVessel.name;
        vessel._nameSource = 'marinesia';
      }
      if ((vessel.TYPE === null || vessel.TYPE === 0) && marinesiaVessel.type !== null) {
        vessel.TYPE = marinesiaVessel.type;
      }
      if (!vessel.IMO && marinesiaVessel.imo) vessel.IMO = marinesiaVessel.imo;
      if (!vessel.CALLSIGN && marinesiaVessel.callsign) vessel.CALLSIGN = marinesiaVessel.callsign;
      if (!vessel.DEST && marinesiaVessel.dest) vessel.DEST = marinesiaVessel.dest;
      if (!vessel.DRAUGHT && marinesiaVessel.draught) vessel.DRAUGHT = marinesiaVessel.draught;
      if ((vessel.A === null || vessel.A === 0) && marinesiaVessel.a) { vessel.A = marinesiaVessel.a; vessel.B = marinesiaVessel.b; }
      if ((vessel.C === null || vessel.C === 0) && marinesiaVessel.c) { vessel.C = marinesiaVessel.c; vessel.D = marinesiaVessel.d; }

      // Persist Marinesia-derived static identity too
      recordStaticIdentity(mmsi, {
        NAME: vessel.NAME, CALLSIGN: vessel.CALLSIGN, TYPE: vessel.TYPE, IMO: vessel.IMO,
        A: vessel.A, B: vessel.B, C: vessel.C, D: vessel.D
      }, vessel._nameSource === 'marinesia' ? 'marinesia' : (vessel._nameSource || 'marinesia'));
    }
    
    // Save cache occasionally
    if (Math.random() < 0.01) saveCache();
    
  } catch (error) {
    console.warn('Error processing AIS message:', sanitizeLogInput(String(error.message)));
    if (DEBUG) console.warn('Message:', sanitizeLogInput(JSON.stringify(message).substring(0, 200)));
  }
}

// Clean up old vessels every 5 minutes
setInterval(() => {
  const cutoff = new Date(Date.now() - vesselCacheTtlMs);
  let removed = 0;
  let classA = 0, classB = 0, navigationAids = 0, unknown = 0;
  
  for (const [mmsi, vessel] of vesselCache.entries()) {
    if (vessel.lastUpdate < cutoff) {
      vesselCache.delete(mmsi);
      removed++;
    } else {
      // Count vessel types for statistics
      if (vessel._messageType === 'PositionReport') classA++;
      else if (vessel._messageType === 'StandardClassBPositionReport' || vessel._messageType === 'ExtendedClassBPositionReport') classB++;
      else if (vessel._messageType === 'AidsToNavigationReport') navigationAids++;
      else unknown++;
    }
  }
  
  // Clean up caches to prevent memory issues
  cleanupCaches();
  
  if (removed > 0) {
    console.log(`Cleaned up ${removed} old vessels. Active: ${classA} Class A, ${classB} Class B, ${navigationAids} nav aids, ${unknown} other`);
    saveCache();
  } else if (DEBUG) {
    console.log(`Vessel count: ${classA} Class A, ${classB} Class B, ${navigationAids} nav aids, ${unknown} other`);
  }
}, 300000);

setInterval(saveCache, 600000);

// Persist the static identity store on its own cadence (only writes when dirty),
// and prune entries whose identity hasn't been re-learned within the TTL.
setInterval(() => {
  const cutoff = Date.now() - STATIC_IDENTITY_TTL;
  let pruned = 0;
  for (const [mmsi, identity] of staticIdentityCache.entries()) {
    if (identity.lastLearned && identity.lastLearned < cutoff) {
      staticIdentityCache.delete(mmsi);
      pruned++;
    }
  }
  if (pruned > 0) { staticIdentityDirty = true; if (DEBUG) console.log(`Pruned ${pruned} stale vessel identities`); }
  saveStaticIdentity();
}, 600000);



// Optional "maxage" query parameter (minutes): only return vessels updated within that time.
// It can only shorten the window; vessels older than the retention (vesselTtlMinutes) are gone already.
function parseMaxAgeMs(value) {
  const minutes = Number(Array.isArray(value) ? value[0] : value);
  if (value === undefined || value === '' || !Number.isFinite(minutes) || minutes <= 0) return null;
  return Math.min(minutes * 60000, vesselCacheTtlMs);
}
function isOlderThan(vessel, maxAgeMs) {
  return maxAgeMs !== null && Date.now() - new Date(vessel.lastUpdate).getTime() > maxAgeMs;
}
// AISHub-compatible REST endpoint
app.get('/ais-proxy/ws.php', async (req, res) => {
  const { username, latmin, latmax, lonmin, lonmax, maxage } = req.query;
  
  // Validate user API key
  const keyValidation = await validateUserApiKey(username);
  if (!keyValidation.valid) {
    return res.status(401).json({ ERROR: true, MESSAGE: 'Unauthorized' });
  }
  
  // Check rate limit
  const rateLimitCheck = checkRateLimit(username || 'anonymous', keyValidation.rateLimit);
  if (!rateLimitCheck.allowed) {
    return res.status(429).json({ ERROR: true, MESSAGE: rateLimitCheck.message });
  }
  
  // Use provided bounding box or default to NZ region
  const minLat = latmin ? parseFloat(latmin) : -48.0;
  const maxLat = latmax ? parseFloat(latmax) : -34.0;
  const minLon = lonmin ? parseFloat(lonmin) : 166.0;
  const maxLon = lonmax ? parseFloat(lonmax) : 179.0;

  const maxAgeMs = parseMaxAgeMs(maxage);
  const vessels = [];
  for (const vessel of vesselCache.values()) {
    if (vessel.LATITUDE >= minLat && vessel.LATITUDE <= maxLat &&
        vessel.LONGITUDE >= minLon && vessel.LONGITUDE <= maxLon) {
      if (isOlderThan(vessel, maxAgeMs)) continue;
      
      // Filter out navigation aids from v1 API (AISHub compatibility)
      if (vessel._messageType === 'AidsToNavigationReport') {
        continue;
      }
      
      vessels.push({
        MMSI: vessel.MMSI,
        TIME: vessel.TIME,
        LONGITUDE: vessel.LONGITUDE,
        LATITUDE: vessel.LATITUDE,
        COG: vessel.COG,
        SOG: vessel.SOG,
        HEADING: vessel.HEADING,
        NAVSTAT: vessel.NAVSTAT,
        IMO: vessel.IMO,
        NAME: vessel.NAME || '',
        CALLSIGN: vessel.CALLSIGN || '',
        TYPE: vessel.TYPE,
        A: vessel.A,
        B: vessel.B,
        C: vessel.C,
        D: vessel.D,
        DRAUGHT: vessel.DRAUGHT,
        DEST: vessel.DEST || '',
        ETA: vessel.ETA
      });
    }
  }

  res.json({ VESSELS: vessels });
});



// Enhanced v2 API endpoint
app.get('/ais-proxy/v2/vessels', async (req, res) => {
  const { username, latmin, latmax, lonmin, lonmax, include, maxage } = req.query;
  
  // Validate user API key
  const keyValidation = await validateUserApiKey(username);
  if (!keyValidation.valid) {
    return res.status(401).json({ error: 'Unauthorized', message: keyValidation.reason });
  }
  
  // Check rate limit
  const rateLimitCheck = checkRateLimit(username || 'anonymous', keyValidation.rateLimit);
  if (!rateLimitCheck.allowed) {
    return res.status(429).json({ error: 'Rate limit exceeded', message: rateLimitCheck.message });
  }
  
  // Parse include filter (default: vessels only)
  const includeTypes = include ? include.split(',') : ['vessels'];
  const includeVessels = includeTypes.includes('vessels') || includeTypes.includes('all');
  const includeNavAids = includeTypes.includes('navigation-aids') || includeTypes.includes('all');
  
  // Use provided bounding box or default to NZ region
  const minLat = latmin ? parseFloat(latmin) : -48.0;
  const maxLat = latmax ? parseFloat(latmax) : -34.0;
  const minLon = lonmin ? parseFloat(lonmin) : 166.0;
  const maxLon = lonmax ? parseFloat(lonmax) : 179.0;

  const maxAgeMs = parseMaxAgeMs(maxage);
  const vessels = [];
  let classA = 0, classB = 0, navigationAids = 0, other = 0;
  let oldestUpdate = new Date();
  let newestUpdate = new Date(0);
  
  for (const vessel of vesselCache.values()) {
    if (vessel.LATITUDE >= minLat && vessel.LATITUDE <= maxLat &&
        vessel.LONGITUDE >= minLon && vessel.LONGITUDE <= maxLon) {
      if (isOlderThan(vessel, maxAgeMs)) continue;
      
      const isNavigationAid = vessel._messageType === 'AidsToNavigationReport';
      const isVessel = !isNavigationAid;
      
      // Apply filtering
      if ((isVessel && !includeVessels) || (isNavigationAid && !includeNavAids)) {
        continue;
      }
      
      // Count vessel types
      if (vessel._messageType === 'PositionReport') classA++;
      else if (vessel._messageType === 'StandardClassBPositionReport' || vessel._messageType === 'ExtendedClassBPositionReport') classB++;
      else if (vessel._messageType === 'AidsToNavigationReport') navigationAids++;
      else other++;
      
      // Track update times
      if (vessel.lastUpdate < oldestUpdate) oldestUpdate = vessel.lastUpdate;
      if (vessel.lastUpdate > newestUpdate) newestUpdate = vessel.lastUpdate;
      
      vessels.push({
        mmsi: vessel.MMSI,
        time: vessel.TIME,
        longitude: vessel.LONGITUDE,
        latitude: vessel.LATITUDE,
        cog: vessel.COG,
        sog: vessel.SOG,
        heading: vessel.HEADING,
        navstat: vessel.NAVSTAT,
        imo: vessel.IMO,
        name: vessel.NAME || '',
        callsign: vessel.CALLSIGN || '',
        type: vessel.TYPE,
        dimensions: {
          a: vessel.A,
          b: vessel.B,
          c: vessel.C,
          d: vessel.D
        },
        draught: vessel.DRAUGHT,
        destination: vessel.DEST || '',
        eta: vessel.ETA,
        // Enhanced fields
        rateOfTurn: vessel._rateOfTurn,
        positionAccuracy: vessel._positionAccuracy,
        timestamp: vessel._timestamp,
        messageType: vessel._messageType,
        valid: vessel._valid,
        lastUpdate: vessel.lastUpdate.toISOString(),
        // Easy identification
        category: isNavigationAid ? 'navigation-aid' : 'vessel',
        nameSource: vessel._nameSource,
        providers: Array.isArray(vessel._providers) ? vessel._providers : [],
        lastProvider: vessel._lastProvider || null
      });
    }
  }

  res.json({
    vessels,
    metadata: {
      totalCount: vessels.length,
      categories: {
        vessels: classA + classB,
        navigationAids
      },
      vesselTypes: {
        classA,
        classB,
        navigationAids,
        other
      },
      filters: {
        applied: include || 'vessels',
        available: ['vessels', 'navigation-aids', 'all']
      },
      boundingBox: {
        minLatitude: minLat,
        maxLatitude: maxLat,
        minLongitude: minLon,
        maxLongitude: maxLon
      },
      dataFreshness: {
        oldestUpdate: vessels.length > 0 ? oldestUpdate.toISOString() : null,
        newestUpdate: vessels.length > 0 ? newestUpdate.toISOString() : null
      },
      generatedAt: new Date().toISOString(),
      apiVersion: '2.0'
    }
  });
});

app.get('/ais-proxy/health', async (req, res) => {
  try {
    const keys = await loadApiKeys();
    const enabledUserKeys = Object.values(keys.users || {}).filter(k => k.enabled).length;
    
    res.json({ 
      status: 'ok', 
      vessels: vesselCache.size,
      uptime: process.uptime(),
      user_keys_configured: enabledUserKeys,
      ais_providers: resolveAISProviderIds(keys),
      ais_providers_connected: Array.from(providerConnections.values()).filter(r => r.ws?.readyState === 1).map(r => r.id),
      ais_provider_keys_configured: resolveAISProviderIds(keys).every(id => !!getProviderKey(keys, id)),
      public_mode: !!keys._publicMode,
      config_bucket: !!CONFIG_BUCKET,
      upload_clients_24h: Array.from(clientStatusCache.values())
        .filter(status => status.lastSeen > new Date(Date.now() - 24 * 60 * 60 * 1000)).length
    });
  } catch (error) {
    res.status(500).json({
      status: 'error',
      message: 'Health check failed'
    });
  }
});



// AIS data upload endpoint (jsonais format)
app.post('/ais-proxy/jsonais/:apiKey', async (req, res) => {
  const apiKey = req.params.apiKey;
  const clientId = apiKey.slice(-4); // Last 4 characters for identification
  
  if (!apiKey || apiKey.length < 8) {
    return res.status(400).json({ error: 'Invalid API key format' });
  }
  
  // Validate API key (use existing user validation)
  const keyValidation = await validateUserApiKey(apiKey);
  if (!keyValidation.valid) {
    return res.status(401).json({ error: 'Unauthorized', message: 'Invalid API key' });
  }
  
  // Rate limiting for uploads
  const rateLimitCheck = checkRateLimit(`upload_${apiKey}`, 100); // 100 uploads per minute
  if (!rateLimitCheck.allowed) {
    return res.status(429).json({ error: 'Rate limit exceeded', message: rateLimitCheck.message });
  }
  
  try {
    const data = req.body;
    
    // Validate request body exists and is not empty
    if (!data || (typeof data === 'object' && Object.keys(data).length === 0)) {
      console.warn(`❌ Empty or invalid request body from client ${clientId}`);
      return res.status(400).json({ error: 'Empty request body' });
    }
    

    
    // Only accept JSONAIS protocol format (single object)
    if (Array.isArray(data)) {
      return res.status(400).json({ error: 'Invalid format', message: 'Expected JSONAIS protocol object, not array' });
    }
    
    const messages = [data];
    
    let processed = 0;
    let errors = 0;
    
    // Update client status
    clientStatusCache.set(clientId, {
      lastSeen: new Date(),
      totalMessages: (clientStatusCache.get(clientId)?.totalMessages || 0) + messages.length,
      lastMessageCount: messages.length,
      apiKey: apiKey
    });
    
    for (const message of messages) {
      try {
        // Diagnostic: log message structure
        const msgStr = JSON.stringify(message);
        console.log(`🔍 Message from ${clientId}: size=${msgStr.length}, hasProtocol=${!!message.protocol}, hasMsgs=${!!message.msgs}, msgsLength=${message.msgs?.length || 0}`);
        
        // Convert jsonais format to the aisstream.io message format that processAISMessage reads
        const aisMessage = convertJsonaisToAIS(message);
        if (aisMessage) {
          console.log(`📡 JSONAIS upload from ${clientId}: MMSI ${aisMessage.MetaData.MMSI}, pos ${aisMessage.MetaData.latitude},${aisMessage.MetaData.longitude}`);
          processAISMessage(aisMessage, 'upload');
          processed++;
        }
      } catch (error) {
        console.warn(`❌ Error processing uploaded AIS message from ${clientId}:`, sanitizeLogInput(String(error.message)));
        errors++;
      }
    }
    
    res.json({
      success: true,
      processed,
      errors,
      total: messages.length,
      clientId,
      timestamp: new Date().toISOString()
    });
    
  } catch (error) {
    // Check if error is due to malformed JSON
    if (error instanceof SyntaxError && error.message.includes('JSON')) {
      console.error(`❌ JSON parsing error from client ${clientId}:`, sanitizeLogInput(String(error.message)));
      if (req.rawBody) {
        console.error(`Raw body length: ${req.rawBody.length}, first 200 chars:`, sanitizeLogInput(req.rawBody.toString().substring(0, 200)));
        
        // Attempt to recover data from truncated JSON
        const recoveredData = attemptJsonRecovery(req.rawBody);
        if (recoveredData) {
          console.log(`🔄 Attempting to recover data from truncated JSON for client ${clientId}`);
          try {
            let processed = 0;
            for (const message of recoveredData.msgs || []) {
              const aisMessage = convertJsonaisToAIS({ msgs: [message] });
              if (aisMessage) {
                console.log(`📡 Recovered JSONAIS upload from ${clientId}: MMSI ${aisMessage.MetaData.MMSI}`);
                processAISMessage(aisMessage, 'upload');
                processed++;
              }
            }
            if (processed > 0) {
              return res.json({
                success: true,
                processed,
                recovered: true,
                message: 'Recovered data from truncated JSON',
                timestamp: new Date().toISOString()
              });
            }
          } catch (recoveryError) {
            console.warn(`Failed to recover from truncated JSON: ${sanitizeLogInput(String(recoveryError.message))}`);
          }
        }
      }
      return res.status(400).json({
        error: 'Invalid JSON',
        message: 'Request body contains malformed JSON - possibly truncated',
        timestamp: new Date().toISOString()
      });
    }
    
    console.error('AIS upload error:', sanitizeLogInput(String(error.message)));
    res.status(500).json({
      error: 'Processing failed',
      message: 'Internal server error',
      timestamp: new Date().toISOString()
    });
  }
});

// Convert JSONAIS protocol format to the aisstream.io message format that processAISMessage reads
function convertJsonaisToAIS(jsonaisMessage) {
  try {
    // Handle truncated AIS-catcher messages (common pattern: cut off at "setting":"N/A)
    if (typeof jsonaisMessage === 'string') {
      // Try to parse truncated JSON string
      try {
        jsonaisMessage = JSON.parse(jsonaisMessage);
      } catch (e) {
        // If parsing fails, try to extract msgs from the string
        const msgsMatch = jsonaisMessage.match(/"msgs":\s*\[(.*?)\]/s);
        if (msgsMatch) {
          try {
            const msgs = JSON.parse(`[${msgsMatch[1]}]`);
            jsonaisMessage = { msgs };
          } catch (e2) {
            return null;
          }
        } else {
          return null;
        }
      }
    }
    
    // Handle AIS-catcher format with top-level msgs array
    if (jsonaisMessage.msgs && Array.isArray(jsonaisMessage.msgs)) {
      if (jsonaisMessage.msgs.length === 0) {
        // Empty msgs array - this is normal for AIS-catcher when no messages received
        return null;
      }
      
      for (const msg of jsonaisMessage.msgs) {
        if (!msg.mmsi || msg.lat === undefined || msg.lon === undefined) {
          continue;
        }
        
        const mmsi = parseInt(msg.mmsi);
        if (mmsi < 100000000 || mmsi > 999999999) {
          continue;
        }
        
        const timestamp = msg.rxtime ? 
          parseJsonaisTime(msg.rxtime) : 
          Math.floor(Date.now() / 1000);
        
        return {
          MetaData: {
            MMSI: mmsi,
            latitude: parseFloat(msg.lat),
            longitude: parseFloat(msg.lon),
            time_utc: new Date(timestamp * 1000).toISOString()
          },
          MessageType: 'PositionReport',
          Message: {
            PositionReport: {
              Cog: msg.course !== undefined ? parseFloat(msg.course) : null,
              Sog: msg.speed !== undefined ? parseFloat(msg.speed) : null,
              TrueHeading: msg.heading !== undefined ? parseInt(msg.heading) : null,
              NavigationalStatus: msg.status !== undefined ? parseInt(msg.status) : null,
              Valid: true
            }
          }
        };
      }
    }
    
    // Handle AIS-catcher format that might be missing msgs array due to truncation
    if (jsonaisMessage.protocol === 'jsonaiscatcher' && !jsonaisMessage.msgs) {
      // This is likely a truncated message or one with no AIS data
      return null;
    }
    
    // Handle AIS-catcher Minimal format (direct message object)
    if (jsonaisMessage.mmsi && jsonaisMessage.lat !== undefined && jsonaisMessage.lon !== undefined) {
      const mmsi = parseInt(jsonaisMessage.mmsi);
      if (mmsi >= 100000000 && mmsi <= 999999999) {
        const timestamp = jsonaisMessage.rxtime ? 
          parseJsonaisTime(jsonaisMessage.rxtime) : 
          Math.floor(Date.now() / 1000);
        
        return {
          MetaData: {
            MMSI: mmsi,
            latitude: parseFloat(jsonaisMessage.lat),
            longitude: parseFloat(jsonaisMessage.lon),
            time_utc: new Date(timestamp * 1000).toISOString()
          },
          MessageType: 'PositionReport',
          Message: {
            PositionReport: {
              Cog: jsonaisMessage.course !== undefined ? parseFloat(jsonaisMessage.course) : null,
              Sog: jsonaisMessage.speed !== undefined ? parseFloat(jsonaisMessage.speed) : null,
              TrueHeading: jsonaisMessage.heading !== undefined ? parseInt(jsonaisMessage.heading) : null,
              NavigationalStatus: jsonaisMessage.status !== undefined ? parseInt(jsonaisMessage.status) : null,
              Valid: true
            }
          }
        };
      }
    }
    
    // Handle full JSONAIS protocol format with groups/msgs structure
    if (jsonaisMessage.groups && Array.isArray(jsonaisMessage.groups)) {
      for (const group of jsonaisMessage.groups) {
        if (group.msgs && Array.isArray(group.msgs)) {
          for (const msg of group.msgs) {
            if (!msg.mmsi || msg.lat === undefined || msg.lon === undefined) {
              continue;
            }
            
            const mmsi = parseInt(msg.mmsi);
            if (mmsi < 100000000 || mmsi > 999999999) {
              continue;
            }
            
            const timestamp = msg.rxtime ? 
              parseJsonaisTime(msg.rxtime) : 
              Math.floor(Date.now() / 1000);
            
            return {
              MetaData: {
                MMSI: mmsi,
                latitude: parseFloat(msg.lat),
                longitude: parseFloat(msg.lon),
                time_utc: new Date(timestamp * 1000).toISOString()
              },
              MessageType: 'PositionReport',
              Message: {
                PositionReport: {
                  Cog: msg.course !== undefined ? parseFloat(msg.course) : null,
                  Sog: msg.speed !== undefined ? parseFloat(msg.speed) : null,
                  TrueHeading: msg.heading !== undefined ? parseInt(msg.heading) : null,
                  NavigationalStatus: msg.status !== undefined ? parseInt(msg.status) : null,
                  Valid: true
                }
              }
            };
          }
        }
      }
    }
    
    // Handle AIS-catcher APRS format
    if (jsonaisMessage.call && jsonaisMessage.lat !== undefined && jsonaisMessage.lng !== undefined) {
      // Extract MMSI from call sign if it follows APRS format (e.g., "123456789")
      const mmsi = parseInt(jsonaisMessage.call);
      if (mmsi >= 100000000 && mmsi <= 999999999) {
        const timestamp = jsonaisMessage.time ? 
          Math.floor(new Date(jsonaisMessage.time).getTime() / 1000) : 
          Math.floor(Date.now() / 1000);
        
        return {
          MetaData: {
            MMSI: mmsi,
            latitude: parseFloat(jsonaisMessage.lat),
            longitude: parseFloat(jsonaisMessage.lng),
            time_utc: new Date(timestamp * 1000).toISOString()
          },
          MessageType: 'PositionReport',
          Message: {
            PositionReport: {
              Cog: jsonaisMessage.course !== undefined ? parseFloat(jsonaisMessage.course) : null,
              Sog: jsonaisMessage.speed !== undefined ? parseFloat(jsonaisMessage.speed) : null,
              TrueHeading: jsonaisMessage.heading !== undefined ? parseInt(jsonaisMessage.heading) : null,
              NavigationalStatus: jsonaisMessage.status !== undefined ? parseInt(jsonaisMessage.status) : null,
              Valid: true
            }
          }
        };
      }
    }
    
    // Handle direct message format (like aprs.fi might accept)
    if (jsonaisMessage.mmsi || jsonaisMessage.MMSI) {
      const mmsi = parseInt(jsonaisMessage.mmsi || jsonaisMessage.MMSI);
      const lat = parseFloat(jsonaisMessage.lat || jsonaisMessage.latitude);
      const lon = parseFloat(jsonaisMessage.lon || jsonaisMessage.lng || jsonaisMessage.longitude);
      
      if (mmsi >= 100000000 && mmsi <= 999999999 && 
          lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
        
        const timestamp = jsonaisMessage.rxtime ? 
          parseJsonaisTime(jsonaisMessage.rxtime) : 
          Math.floor(Date.now() / 1000);
        
        return {
          MetaData: {
            MMSI: mmsi,
            latitude: lat,
            longitude: lon,
            time_utc: new Date(timestamp * 1000).toISOString()
          },
          MessageType: 'PositionReport',
          Message: {
            PositionReport: {
              Cog: jsonaisMessage.course !== undefined ? parseFloat(jsonaisMessage.course) : null,
              Sog: jsonaisMessage.speed !== undefined ? parseFloat(jsonaisMessage.speed) : null,
              TrueHeading: jsonaisMessage.heading !== undefined ? parseInt(jsonaisMessage.heading) : null,
              NavigationalStatus: jsonaisMessage.status !== undefined ? parseInt(jsonaisMessage.status) : null,
              Valid: true
            }
          }
        };
      }
    }
    
    // Handle array of messages
    if (Array.isArray(jsonaisMessage)) {
      for (const msg of jsonaisMessage) {
        const result = convertJsonaisToAIS(msg);
        if (result) return result; // Return first valid message
      }
    }
    
    return null;
  } catch (error) {
    console.warn('Error converting JSONAIS message:', sanitizeLogInput(String(error.message)));
    return null;
  }
}

// Parse JSONAIS time format (YYYYMMDDHHMMSS)
function parseJsonaisTime(timeStr) {
  if (!timeStr || timeStr.length !== 14) return undefined;
  const year = timeStr.substr(0, 4);
  const month = timeStr.substr(4, 2);
  const day = timeStr.substr(6, 2);
  const hour = timeStr.substr(8, 2);
  const minute = timeStr.substr(10, 2);
  const second = timeStr.substr(12, 2);
  return Math.floor(new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`).getTime() / 1000);
}

// Validate JSONAIS structure - be permissive like aprs.fi
function validateJsonaisStructure(data) {
  if (!data || typeof data !== 'object') return false;
  
  // Accept any object that has potential AIS data
  // Don't validate structure completeness - let convertJsonaisToAIS handle it
  return true;
}

// Attempt to recover from truncated JSON by trying to parse what we have
function attemptJsonRecovery(rawBody) {
  if (!rawBody) return null;
  
  const bodyStr = rawBody.toString();
  
  // Look for the msgs array in truncated JSON
  const msgsMatch = bodyStr.match(/"msgs":\s*\[(.*?)\]/s);
  if (msgsMatch) {
    try {
      const msgsStr = `[${msgsMatch[1]}]`;
      const msgs = JSON.parse(msgsStr);
      if (Array.isArray(msgs) && msgs.length > 0) {
        return { msgs };
      }
    } catch (e) {
      // Failed to parse msgs array
    }
  }
  
  return null;
}

// Client status endpoint
app.get('/ais-proxy/status', async (req, res) => {
  const { username } = req.query;
  
  // Validate user API key
  const keyValidation = await validateUserApiKey(username);
  if (!keyValidation.valid) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  
  const now = new Date();
  const last24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  
  const activeClients = [];
  
  for (const [clientId, status] of clientStatusCache.entries()) {
    if (status.lastSeen > last24h) {
      activeClients.push({
        clientId,
        lastSeen: status.lastSeen.toISOString(),
        totalMessages: status.totalMessages,
        lastMessageCount: status.lastMessageCount,
        hoursAgo: Math.round((now - status.lastSeen) / (1000 * 60 * 60) * 10) / 10
      });
    }
  }
  
  // Sort by most recent
  activeClients.sort((a, b) => new Date(b.lastSeen) - new Date(a.lastSeen));
  
  res.json({
    activeClients,
    totalActiveClients: activeClients.length,
    timeWindow: '24 hours',
    timestamp: now.toISOString()
  });
});

// Clean up old client status entries
setInterval(() => {
  const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000); // 48 hours
  let removed = 0;
  
  for (const [clientId, status] of clientStatusCache.entries()) {
    if (status.lastSeen < cutoff) {
      clientStatusCache.delete(clientId);
      removed++;
    }
  }
  
  if (removed > 0 && DEBUG) {
    console.log(`Cleaned up ${removed} old client status entries`);
  }
}, 3600000); // Every hour

// Enhanced v2 health endpoint
app.get('/ais-proxy/v2/health', async (req, res) => {
  try {
    const keys = await loadApiKeys();
    const enabledUserKeys = Object.values(keys.users || {}).filter(k => k.enabled).length;
    
    // Calculate vessel statistics
    let classA = 0, classB = 0, navigationAids = 0, other = 0;
    let oldestUpdate = new Date();
    let newestUpdate = new Date(0);
    
    for (const vessel of vesselCache.values()) {
      if (vessel._messageType === 'PositionReport') classA++;
      else if (vessel._messageType === 'StandardClassBPositionReport' || vessel._messageType === 'ExtendedClassBPositionReport') classB++;
      else if (vessel._messageType === 'AidsToNavigationReport') navigationAids++;
      else other++;
      
      if (vessel.lastUpdate < oldestUpdate) oldestUpdate = vessel.lastUpdate;
      if (vessel.lastUpdate > newestUpdate) newestUpdate = vessel.lastUpdate;
    }
    
    res.json({
      status: 'ok',
      apiVersion: '2.0',
      uptime: process.uptime(),
      vessels: {
        total: vesselCache.size,
        classA,
        classB,
        navigationAids,
        other
      },

      dataFreshness: {
        oldestUpdate: vesselCache.size > 0 ? oldestUpdate.toISOString() : null,
        newestUpdate: vesselCache.size > 0 ? newestUpdate.toISOString() : null
      },
      configuration: {
        userKeysConfigured: enabledUserKeys,
        aisProviders: resolveAISProviderIds(keys),
        aisProviderKeysConfigured: Object.fromEntries(resolveAISProviderIds(keys).map(id => [id, !!getProviderKey(keys, id)])),
        publicMode: !!keys._publicMode,
        configBucket: !!CONFIG_BUCKET,
        debugMode: DEBUG
      },
      websocket: {
        connected: Array.from(providerConnections.values()).some(r => r.ws?.readyState === 1),
        reconnectAttempts: Math.max(0, ...Array.from(providerConnections.values()).map(r => r.reconnectAttempts)),
        providers: Object.fromEntries(Array.from(providerConnections.values()).map(r => [r.id, {
          state: r.state,
          connected: r.ws?.readyState === 1,
          reconnectAttempts: r.reconnectAttempts,
          connectedSince: r.state === 'connected' && r.connectedAt ? new Date(r.connectedAt).toISOString() : null,
          lastCloseCode: r.lastCloseCode,
          lastCloseReason: r.lastCloseReason,
          lastError: r.lastError,
          authFailures: r.authFailures,
          nextRetryAt: r.state === 'auth-failed' && r.failedAt ? new Date(r.failedAt + authRetryDelayMs(r.authFailures)).toISOString() : null
        }]))
      },
      // Per-provider delivery, for comparing providers. Window defaults to 60 minutes (?window=minutes, 1-360).
      providerStats: getProviderStatsSummary(Math.min(Math.max(parseInt(req.query.window) || 60, 1), 360) * 60000),
      vesselTtlMinutes: Math.round(vesselCacheTtlMs / 60000),
      openWatersVessels: {
        enabled: openWatersRest.enabled,
        cachedVessels: openWatersCache.size,
        lastPoll: openWatersRest.lastPoll ? openWatersRest.lastPoll.toISOString() : null,
        lastError: openWatersRest.lastError,
        pollInterval: openWatersRest.pollInterval
      },
      marinesia: {
        enabled: marinesiaEnabled,
        cachedVessels: marinesiaCache.size,
        lastPoll: marinesiaLastPoll ? marinesiaLastPoll.toISOString() : null,
        pollInterval: marinesiaPollInterval
      },
      staticIdentity: {
        storedVessels: staticIdentityCache.size
      },
      uploadClients: {
        totalClients: clientStatusCache.size,
        activeClients24h: Array.from(clientStatusCache.values())
          .filter(status => status.lastSeen > new Date(Date.now() - 24 * 60 * 60 * 1000)).length
      },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({
      status: 'error',
      message: 'Health check failed',
      timestamp: new Date().toISOString()
    });
  }
});

// Graceful shutdown
process.on('SIGTERM', () => {
  console.log('Received SIGTERM, shutting down gracefully');
  closeAllProviderConnections(1000, 'Server shutdown');
  saveCache();
  saveStaticIdentity();
  process.exit(0);
});

process.on('SIGINT', () => {
  console.log('Received SIGINT, shutting down gracefully');
  closeAllProviderConnections(1000, 'Server shutdown');
  saveCache();
  saveStaticIdentity();
  process.exit(0);
});

// Marinesia vessel enrichment
const marinesiaCache = new Map(); // MMSI -> vessel data from Marinesia
let marinesiaEnabled = false;
let marinesiaLastPoll = null;
let marinesiaInterval = null;
let marinesiaPollInterval = MARINESIA_DEFAULT_POLL_INTERVAL;

// Map Marinesia type text to AIS type codes
const MARINESIA_TYPE_MAP = {
  'tanker': 80, 'cargo': 70, 'passenger': 60, 'fishing': 30,
  'tug': 52, 'towing': 52, 'pilot': 50, 'pleasure craft': 37,
  'sailing': 36, 'military': 35, 'high speed craft': 40,
  'search and rescue': 51, 'law enforcement': 55,
  'dredging': 33, 'diving': 33, 'supply ship': 79,
  'wing in ground (wig)': 20, 'port tender': 53, 'anti-pollution': 54,
  'medical': 58
};

async function pollMarinesia() {
  const apiKey = await getMarinesiaKey();
  if (!apiKey) {
    if (marinesiaEnabled) {
      console.warn('Marinesia API key removed, disabling enrichment');
      marinesiaEnabled = false;
    }
    return;
  }

  const { lat_min, lat_max, long_min, long_max } = MARINESIA_BOUNDING_BOX;
  const url = `https://api.marinesia.com/api/v2/vessel/area?lat_min=${lat_min}&lat_max=${lat_max}&long_min=${long_min}&long_max=${long_max}&key=${apiKey}`;
  const keyHint = apiKey.slice(-4);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 20000);

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { 'Accept': 'application/json', 'User-Agent': 'ais-proxy/1.0' }
    });
    clearTimeout(timeoutId);

    if (!response.ok) {
      console.warn(`Marinesia API returned ${response.status} (key: ...${keyHint})`);
      return;
    }

    const body = await response.json();
    const vessels = body.data || [];

    let added = 0;
    let enriched = 0;
    for (const v of vessels) {
      if (!v.mmsi) continue;
      if (!isValidMMSI(v.mmsi)) continue;
      const typeKey = (v.type || '').toLowerCase();
      const mappedType = MARINESIA_TYPE_MAP[typeKey] ?? null;
      const marinesiaTs = v.ts ? new Date(v.ts + 'Z') : new Date();

      // Skip vessels with data older than cache TTL
      if (Date.now() - marinesiaTs.getTime() > vesselCacheTtlMs) continue;

      marinesiaCache.set(v.mmsi, {
        name: v.name || '',
        imo: v.imo || null,
        type: mappedType,
        typeText: v.type || null,
        flag: v.flag || null,
        dest: v.dest || '',
        draught: v.draught || null,
        callsign: '',
        a: v.a || null, b: v.b || null, c: v.c || null, d: v.d || null
      });

      // Persist Marinesia static identity regardless of whether the vessel is
      // currently in the position cache, so it can be re-applied after eviction.
      recordStaticIdentity(v.mmsi, {
        NAME: v.name, TYPE: mappedType, IMO: v.imo,
        A: v.a, B: v.b, C: v.c, D: v.d
      }, 'marinesia');

      const cached = vesselCache.get(v.mmsi);
      if (cached) {
        // Enrich existing vessel with missing static data
        if (!cached.NAME && v.name) { cached.NAME = v.name; cached._nameSource = 'marinesia'; enriched++; }
        if ((cached.TYPE === null || cached.TYPE === 0) && mappedType !== null) cached.TYPE = mappedType;
        if (!cached.IMO && v.imo) cached.IMO = v.imo;
        if (!cached.DEST && v.dest) cached.DEST = v.dest;
        if (!cached.DRAUGHT && v.draught) cached.DRAUGHT = v.draught;
        if ((cached.A === null || cached.A === 0) && v.a) { cached.A = v.a; cached.B = v.b; }
        if ((cached.C === null || cached.C === 0) && v.c) { cached.C = v.c; cached.D = v.d; }
        // Update position if Marinesia data is newer
        if (marinesiaTs > cached.lastUpdate) {
          cached.LATITUDE = v.lat;
          cached.LONGITUDE = v.lng;
          cached.COG = v.cog;
          cached.SOG = v.sog;
          cached.HEADING = v.hdt;
          cached.NAVSTAT = v.status;
          cached._rateOfTurn = v.rot;
          cached.TIME = marinesiaTs.toISOString().replace('T', ' ').replace('Z', ' UTC');
          cached.lastUpdate = marinesiaTs;
        }
      } else {
        // Add new vessel from Marinesia
        const newVessel = {
          MMSI: v.mmsi,
          NAME: v.name || '',
          CALLSIGN: '',
          DEST: v.dest || '',
          TYPE: mappedType,
          IMO: v.imo || null,
          DRAUGHT: v.draught || null,
          A: v.a || null, B: v.b || null, C: v.c || null, D: v.d || null,
          ETA: v.eta || null,
          LATITUDE: v.lat,
          LONGITUDE: v.lng,
          COG: v.cog,
          SOG: v.sog,
          HEADING: v.hdt,
          NAVSTAT: v.status,
          TIME: marinesiaTs.toISOString().replace('T', ' ').replace('Z', ' UTC'),
          lastUpdate: marinesiaTs,
          _rateOfTurn: v.rot,
          _positionAccuracy: null,
          _timestamp: null,
          _aisVersion: null,
          _fixType: null,
          _valid: null,
          _messageType: 'PositionReport',
          _nameSource: v.name ? 'marinesia' : null,
          _dataSource: 'marinesia'
        };
        // Backfill any previously-learned identity Marinesia didn't include this poll
        applyStaticIdentity(newVessel);
        vesselCache.set(v.mmsi, newVessel);
        added++;
      }
    }

    marinesiaLastPoll = new Date();
    if (!marinesiaEnabled) {
      marinesiaEnabled = true;
      console.log(`Marinesia enrichment enabled (${marinesiaPollInterval/1000}s interval)`);
    }
    console.log(`Marinesia: ${vessels.length} vessels fetched, ${added} added, ${enriched} enriched, ${marinesiaCache.size} cached (key: ...${keyHint})`);
  } catch (error) {
    clearTimeout(timeoutId);
    if (error.name === 'AbortError') {
      console.warn('Marinesia poll timed out');
    } else {
      console.warn('Marinesia poll failed:', sanitizeLogInput(String(error.message)));
    }
  }
}

// Open Waters vessel enrichment: names and static data from GET /v1/vessels (the same token as the stream).
// Preferred over Marinesia, which stays as a fallback and as an extra position source.
const OPENWATERS_REST_URL = 'https://ais.openwaters.io/v1/vessels';
const OPENWATERS_USER_AGENT = 'tak-nz-ais-proxy/1.4 (https://github.com/TAK-NZ/utils-infra)';
const OPENWATERS_DEFAULT_REST_POLL_INTERVAL = 60000;
const OPENWATERS_MIN_REST_POLL_INTERVAL = 30000;
let openWatersCache = new Map(); // MMSI -> static data from the latest successful poll
const openWatersRest = { enabled: false, lastPoll: null, lastError: null, pollInterval: OPENWATERS_DEFAULT_REST_POLL_INTERVAL, polling: false };
// Fill a vessel from an Open Waters record. Fills only missing fields, except that an Open Waters name
// replaces a name that came from Marinesia. A name the vessel broadcast itself is never replaced.
// Returns true when the vessel's name changed.
function applyOpenWatersRecord(vessel, rec) {
  let nameChanged = false;
  if (rec.name && (!vessel.NAME || vessel._nameSource === 'marinesia')) {
    nameChanged = vessel.NAME !== rec.name;
    vessel.NAME = rec.name;
    vessel._nameSource = 'openwaters';
  }
  if ((vessel.TYPE === null || vessel.TYPE === undefined || vessel.TYPE === 0) && rec.type) vessel.TYPE = rec.type;
  if (!vessel.IMO && rec.imo) vessel.IMO = rec.imo;
  if (!vessel.CALLSIGN && rec.callsign) vessel.CALLSIGN = rec.callsign;
  if (!vessel.DEST && rec.dest) vessel.DEST = rec.dest;
  if (!vessel.DRAUGHT && rec.draught) vessel.DRAUGHT = rec.draught;
  if ((vessel.A === null || vessel.A === 0) && rec.a) { vessel.A = rec.a; vessel.B = rec.b; }
  if ((vessel.C === null || vessel.C === 0) && rec.c) { vessel.C = rec.c; vessel.D = rec.d; }
  return nameChanged;
}
async function pollOpenWaters() {
  if (openWatersRest.polling) return;
  openWatersRest.polling = true;
  try {
    const keys = await loadApiKeys();
    const token = getProviderKey(keys, 'openwaters') || process.env.OPENWATERS_API_KEY;
    if (!token || keys.openwaters?.restEnabled === false) {
      if (openWatersRest.enabled) {
        console.log('Open Waters vessel enrichment disabled (no token or restEnabled=false)');
        openWatersRest.enabled = false;
        openWatersCache = new Map();
      }
      return;
    }
    const { lat_min, lat_max, long_min, long_max } = MARINESIA_BOUNDING_BOX;
    // Only vessels we could still hold matter, so ask for no more than the retention window
    const window = `${Math.max(1, Math.ceil(vesselCacheTtlMs / 60000))}m`;
    const params = new URLSearchParams({
      bbox: `${lat_min},${long_min},${lat_max},${long_max}`,
      kind: 'vessel,aton',
      max_age: window,
      max_age_moving: window
    });
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 20000);
    let response;
    try {
      response = await fetch(`${OPENWATERS_REST_URL}?${params}`, {
        signal: controller.signal,
        headers: { 'Accept': 'application/json', 'User-Agent': OPENWATERS_USER_AGENT, 'Authorization': `Bearer ${token}` }
      });
    } finally {
      clearTimeout(timeoutId);
    }
    if (!response.ok) {
      openWatersRest.lastError = `HTTP ${response.status}`;
      console.warn(`Open Waters vessels API returned ${response.status} (token: ...${token.slice(-4)})`);
      return;
    }
    const body = await response.json();
    const records = new Map();
    for (const feature of body.features || []) {
      const p = feature?.properties;
      if (!p || !p.mmsi || !isValidMMSI(p.mmsi)) continue;
      records.set(p.mmsi, {
        name: typeof p.name === 'string' ? p.name.trim() : '',
        type: p.type || null,
        imo: p.imo || null,
        callsign: typeof p.callsign === 'string' ? p.callsign.trim() : '',
        dest: typeof p.destination === 'string' ? p.destination.trim() : '',
        draught: p.draught || null,
        a: p.to_bow || null, b: p.to_stern || null, c: p.to_port || null, d: p.to_starboard || null
      });
    }
    openWatersCache = records;
    let namesChanged = 0;
    for (const [mmsi, vessel] of vesselCache) {
      const rec = records.get(mmsi);
      if (!rec) continue;
      if (applyOpenWatersRecord(vessel, rec)) namesChanged++;
      recordStaticIdentity(mmsi, {
        NAME: vessel.NAME, CALLSIGN: vessel.CALLSIGN, TYPE: vessel.TYPE, IMO: vessel.IMO,
        A: vessel.A, B: vessel.B, C: vessel.C, D: vessel.D
      }, vessel._nameSource || 'openwaters');
    }
    openWatersRest.lastPoll = new Date();
    openWatersRest.lastError = null;
    if (!openWatersRest.enabled) {
      openWatersRest.enabled = true;
      console.log(`Open Waters vessel enrichment enabled (${openWatersRest.pollInterval / 1000}s interval)`);
    }
    if (namesChanged > 0 || DEBUG) {
      console.log(`Open Waters: ${records.size} vessels fetched, ${namesChanged} names set (token: ...${token.slice(-4)})`);
    }
  } catch (error) {
    openWatersRest.lastError = error.name === 'AbortError' ? 'timeout' : sanitizeLogInput(String(error.message || error));
    console.warn('Open Waters vessels poll failed:', openWatersRest.lastError);
  } finally {
    openWatersRest.polling = false;
  }
}
async function startOpenWatersEnrichment() {
  const keys = await loadApiKeys();
  const configured = Number(keys.openwaters?.restPollInterval ?? process.env.OPENWATERS_REST_POLL_INTERVAL);
  openWatersRest.pollInterval = Number.isFinite(configured) && configured > 0
    ? Math.max(configured, OPENWATERS_MIN_REST_POLL_INTERVAL)
    : OPENWATERS_DEFAULT_REST_POLL_INTERVAL;
  await pollOpenWaters();
  // The poll re-reads the config each time, so adding or removing the token takes effect without a restart
  setInterval(pollOpenWaters, openWatersRest.pollInterval);
}
async function startMarinesiaEnrichment() {
  const keys = await loadApiKeys();
  const apiKey = keys.marinesia?.apiKey || process.env.MARINESIA_API_KEY;
  if (!apiKey) {
    console.log('Marinesia API key not configured, enrichment disabled');
    return;
  }
  marinesiaPollInterval = keys.marinesia?.pollInterval || parseInt(process.env.MARINESIA_POLL_INTERVAL) || MARINESIA_DEFAULT_POLL_INTERVAL;
  const keyHint = apiKey.slice(-4);
  console.log(`Starting Marinesia enrichment (interval: ${marinesiaPollInterval/1000}s, key: ...${keyHint})`);
  await pollMarinesia();
  marinesiaInterval = setInterval(pollMarinesia, marinesiaPollInterval);
}

app.listen(PORT, () => {
  console.log(`AIS Proxy server running on port ${PORT}`);
  loadStaticIdentity();
  loadCache();
  // Re-apply persisted identity to any cached vessels that came back nameless
  let restored = 0;
  for (const vessel of vesselCache.values()) {
    const before = vessel.NAME;
    applyStaticIdentity(vessel);
    if (!before && vessel.NAME) restored++;
  }
  if (restored > 0) console.log(`Restored names for ${restored} cached vessels from identity store`);
  reconcileProviders();
  setInterval(reconcileProviders, PROVIDER_RECONCILE_INTERVAL);
  startOpenWatersEnrichment();
  startMarinesiaEnrichment();
});