// Tiny wrapper around the Upstash Redis REST API.
// Only three commands are needed: HSET, HDEL and HGETALL.
// Plain fetch keeps the bot free of extra npm packages.

const REST_URL = process.env.UPSTASH_REDIS_REST_URL;
const REST_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

// Hash of "guildId:userId" -> expiry time
const EXPIRY_HASH = process.env.BYPASS_EXPIRY_HASH || 'bypass-expiry';

// Hash of "channelId:messageId" -> time when the bot message is deleted
const DELETE_HASH = process.env.BYPASS_DELETE_HASH || 'bypass-delete';

// Set by index.js so a storage failure can be reported to the owner,
// not only printed to the Render log.
let errorHandler = null;

function setErrorHandler(handler) {
  errorHandler = handler;
}

function notify(what, error) {
  if (typeof errorHandler === 'function') {
    errorHandler(what, error);
  } else {
    console.log(`Upstash: ${what}:`, error.message);
  }
}

function enabled() {
  return Boolean(REST_URL && REST_TOKEN);
}

async function send(command) {
  const res = await fetch(REST_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${REST_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(command)
  });

  const body = await res.json().catch(() => null);

  if (!res.ok || (body && body.error)) {
    throw new Error(body && body.error ? body.error : `HTTP ${res.status}`);
  }

  return body ? body.result : null;
}

// A Redis outage must never stop the bot from handling a command,
// so write errors are reported instead of thrown.
async function set(field, value, hash = EXPIRY_HASH) {
  if (!enabled()) return false;
  try {
    await send(['HSET', hash, field, String(value)]);
    return true;
  } catch (e) {
    notify('could not save expiry', e);
    return false;
  }
}

async function remove(field, hash = EXPIRY_HASH) {
  if (!enabled()) return false;
  try {
    await send(['HDEL', hash, field]);
    return true;
  } catch (e) {
    notify('could not delete expiry', e);
    return false;
  }
}

// Returns a Map of field -> number. Throws on a real failure
// so the caller can tell "nothing stored" from "could not read".
async function all(hash = EXPIRY_HASH) {
  if (!enabled()) return new Map();
  return toMap(await send(['HGETALL', hash]));
}

function toMap(raw) {
  const map = new Map();

  if (!raw) return map;

  // Upstash sends HGETALL as a flat [field, value, field, value] array,
  // but an object is handled too in case the response format changes.
  if (Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const value = Number(raw[i + 1]);
      if (Number.isFinite(value)) map.set(String(raw[i]), value);
    }
  } else if (typeof raw === 'object') {
    for (const [field, value] of Object.entries(raw)) {
      const expiresAt = Number(value);
      if (Number.isFinite(expiresAt)) map.set(field, expiresAt);
    }
  }

  return map;
}

module.exports = {
  enabled,
  set,
  remove,
  all,
  toMap,
  setErrorHandler,
  expiryHash: EXPIRY_HASH,
  deleteHash: DELETE_HASH
};
