import Redis from "ioredis";
import { getDefaultContainerName } from "./constants.js";

const connectionString = process.env["REDIS_CONNECTION_STRING"];


const legacyContainerKey = (hash, containerName) => {
  if (!hash || !containerName) return null;
  return `${hash}:${containerName}`;
};

// Create a mock client for test environment when Redis is not configured
const createMockClient = () => {
  const store = new Map();
  const expirations = new Map();
  const hashMap = new Map();
  const locks = new Map(); // For lock simulation

  const getIfFresh = (key) => {
    const expiresAt = expirations.get(key);
    if (expiresAt && Date.now() >= expiresAt) {
      expirations.delete(key);
      store.delete(key);
      return null;
    }
    return store.has(key) ? store.get(key) : null;
  };

  return {
    connected: false,
    // Reset all in-memory state (used between test files to prevent leakage)
    _reset() {
      store.clear();
      expirations.clear();
      hashMap.clear();
      locks.clear();
    },
    async connect() { return Promise.resolve(); },
    async publish() { return Promise.resolve(); },
    async hscan(hashName, cursor, _count, count) {
      const entries = [...(hashMap.get(hashName) || new Map())];
      const start = Number(cursor);
      const end = Math.min(start + Number(count), entries.length);
      return [end === entries.length ? '0' : String(end), entries.slice(start, end).flat()];
    },
    async hgetall(hashName) {
      const hash = hashMap.get(hashName);
      return hash ? Object.fromEntries(hash) : {};
    },
    async hset(hashName, key, value) {
      if (!hashMap.has(hashName)) {
        hashMap.set(hashName, new Map());
      }
      hashMap.get(hashName).set(key, value);
      return Promise.resolve();
    },
    async hget(hashName, key) {
      const hash = hashMap.get(hashName);
      return hash ? hash.get(key) || null : null;
    },
    async hdel(hashName, key) {
      const hash = hashMap.get(hashName);
      if (hash && hash.has(key)) {
        hash.delete(key);
        return 1;
      }
      return 0;
    },
    async set(key, value, ...options) {
      // Handle SET with NX (only set if not exists) and EX (expiration)
      if (options.includes('NX')) {
        if (locks.has(key)) {
          return null; // Lock already exists
        }
        locks.set(key, Date.now());
        // Handle expiration if EX is provided
        const exIndex = options.indexOf('EX');
        if (exIndex !== -1 && options[exIndex + 1]) {
          const ttl = options[exIndex + 1] * 1000; // Convert to milliseconds
          setTimeout(() => locks.delete(key), ttl);
        }
        return 'OK';
      }
      store.set(key, value);
      const exIndex = options.indexOf('EX');
      if (exIndex !== -1 && options[exIndex + 1]) {
        expirations.set(key, Date.now() + (options[exIndex + 1] * 1000));
      }
      return 'OK';
    },
    async get(key) {
      return getIfFresh(key);
    },
    async del(key) {
      locks.delete(key);
      store.delete(key);
      expirations.delete(key);
      return 1;
    },
    async eval(script, numKeys, ...args) {
      if (script.includes('catalog-compare-and-set')) {
        const [map, key, expected, replacement] = args;
        if (await this.hget(map, key) !== expected) return 0;
        if (replacement) await this.hset(map, key, replacement);
        else await this.hdel(map, key);
        return 1;
      }
      // Mock implementation for atomic get-and-delete operation
      if (script.includes('hget') && script.includes('hdel')) {
        const hashName = args[0];
        const key = args[1];
        const hash = hashMap.get(hashName);
        if (hash && hash.has(key)) {
          const value = hash.get(key);
          hash.delete(key);
          return value;
        }
        return null;
      }
      throw new Error('Mock eval only supports atomic get-and-delete');
    },
  };
};

const DEFAULT_REDIS_CONNECT_TIMEOUT_MS = 10000;
const DEFAULT_REDIS_SOCKET_TIMEOUT_MS = 4000;
const DEFAULT_REDIS_COMMAND_TIMEOUT_MS = 4000;
const DEFAULT_REDIS_KEEPALIVE_MS = 15000;

function parsePositiveMs(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const createRetryStrategy = () => (times) => {
  // Exponential backoff: 200ms, 400ms, 800ms... capped at 30s.
  // Never permanently stop reconnecting on long-lived replicas so transient
  // Azure Redis failovers/maintenance windows always recover automatically.
  const delay = Math.min(100 * Math.pow(2, Math.min(times, 9)), 30000);
  if (times <= 10 || times % 10 === 0) {
    console.warn(
      `[redis] Connection retry attempt ${times}, waiting ${delay}ms`,
    );
  }
  return delay;
};

const createRedisClientOptions = (env = process.env) => ({
  retryStrategy: createRetryStrategy(),
  enableReadyCheck: true,
  connectTimeout: parsePositiveMs(
    env.REDIS_CONNECT_TIMEOUT_MS,
    DEFAULT_REDIS_CONNECT_TIMEOUT_MS,
  ),
  // Keep idle TCP connections alive through Azure load balancers/firewalls.
  keepAlive: parsePositiveMs(env.REDIS_KEEPALIVE_MS, DEFAULT_REDIS_KEEPALIVE_MS),
  // Destroy half-open sockets promptly instead of hanging ~15m on OS TCP ETIMEDOUT.
  socketTimeout: parsePositiveMs(
    env.REDIS_SOCKET_TIMEOUT_MS,
    DEFAULT_REDIS_SOCKET_TIMEOUT_MS,
  ),
  // Bound individual Redis commands so callers degrade gracefully to blob storage.
  commandTimeout: parsePositiveMs(
    env.REDIS_COMMAND_TIMEOUT_MS,
    DEFAULT_REDIS_COMMAND_TIMEOUT_MS,
  ),
  // If Redis is down, don't indefinitely queue cache operations in memory.
  // We'll catch and log failures at call sites instead.
  enableOfflineQueue: false,
  // Fail fast on commands during connection issues.
  maxRetriesPerRequest: 1,
});

// Only create real Redis client if connection string is provided
let client;
if (connectionString && process.env.NODE_ENV !== 'test') {
  // ioredis client with explicit error handling to avoid:
  //   [ioredis] Unhandled error event: Error: read ETIMEDOUT
  //
  // This Redis usage is a cache / coordination layer for the file-handler.
  // It should degrade gracefully when Redis is unavailable.
  client = new Redis(connectionString, createRedisClientOptions());

  // IMPORTANT: prevent process crashes on connection errors
  client.on("error", (error) => {
    const code = error?.code ? ` (${error.code})` : "";
    console.error(`[redis] Client error${code}: ${error?.message || error}`);
  });
  client.on("connect", () => {
    console.log("[redis] Connected");
  });
  client.on("ready", () => {
    console.log("[redis] Ready");
  });
  client.on("close", () => {
    console.warn("[redis] Connection closed");
  });
  client.on("reconnecting", (delay) => {
    console.warn(`[redis] Reconnecting in ${delay}ms`);
  });
} else {
  console.log('Using mock Redis client for tests or missing connection string');
  client = createMockClient();
}

const channel = "requestProgress";

const publishRequestProgress = async (data) => {
  try {
    const message = JSON.stringify(data);
    console.log(`Publishing message ${message} to channel ${channel}`);
    await client.publish(channel, message);
  } catch (error) {
    console.error(`Error publishing message: ${error}`);
  }
};

// Function to get all key value pairs in "FileStoreMap" hash map
const getAllFileStoreMap = async () => {
  try {
    const allKeyValuePairs = await client.hgetall("FileStoreMap");
    // Parse each JSON value in the returned object
    for (const key in allKeyValuePairs) {
      try {
        // Modify the value directly in the returned object
        allKeyValuePairs[key] = JSON.parse(allKeyValuePairs[key]);
      } catch (error) {
        console.error(`Error parsing JSON for key ${key}: ${error}`);
        // keep original value if parsing failed
      }
    }
    return allKeyValuePairs;
  } catch (error) {
    console.error(
      `Error getting all key-value pairs from FileStoreMap: ${error}`,
    );
    return {}; // Return null or any default value indicating an error occurred
  }
};

// Function to set key value in "FileStoreMap" hash map
// If contextId is provided, writes to context-scoped map: FileStoreMap:ctx:<contextId>
// Otherwise writes to unscoped map: FileStoreMap
// Key is always the raw hash (no scoping in the key itself)
const setFileStoreMap = async (hash, value, contextId = null) => {
  try {
    if (!hash) {
      console.error("setFileStoreMap: hash is required");
      return;
    }

    // Create a copy of value to avoid mutating the original
    const valueToStore = { ...value };

    // Remove 'message' field - it's only for the upload response, not for persistence
    delete valueToStore.message;

    // Remove shortLivedUrl fields - they're only for responses, not for persistence
    // Store only persisted URLs (url, gcs, converted.url, converted.gcs)
    delete valueToStore.shortLivedUrl;
    if (valueToStore.converted) {
      const convertedCopy = { ...valueToStore.converted };
      delete convertedCopy.shortLivedUrl;
      valueToStore.converted = convertedCopy;
    }

    // Only set timestamp if one doesn't already exist
    if (!valueToStore.timestamp) {
      valueToStore.timestamp = new Date().toISOString();
    }

    // Determine which map to write to
    if (contextId) {
      // Write to context-scoped map with raw hash as key
      const contextMapKey = `FileStoreMap:ctx:${contextId}`;
      await client.hset(contextMapKey, hash, JSON.stringify(valueToStore));
    } else {
      // Write to unscoped map (backward compatibility)
      await client.hset("FileStoreMap", hash, JSON.stringify(valueToStore));
    }
  } catch (error) {
    console.error(`Error setting key in FileStoreMap: ${error}`);
  }
};

// Function to get all files for a context from context-scoped hash map
const getAllFilesForContext = async (contextId) => {
  try {
    if (!contextId) {
      return {};
    }
    const contextMapKey = `FileStoreMap:ctx:${contextId}`;
    const allKeyValuePairs = await client.hgetall(contextMapKey);
    // Parse each JSON value in the returned object
    for (const key in allKeyValuePairs) {
      try {
        allKeyValuePairs[key] = JSON.parse(allKeyValuePairs[key]);
      } catch (error) {
        console.error(`Error parsing JSON for key ${key}: ${error}`);
        // keep original value if parsing failed
      }
    }
    return allKeyValuePairs;
  } catch (error) {
    // Redact contextId in error logs for security
    const { redactContextId } = await import("./utils/logSecurity.js");
    const redactedContextId = redactContextId(contextId);
    console.error(`Error getting all files for context ${redactedContextId}: ${error}`);
    return {};
  }
};

// Deletion must fail closed: an unavailable or incomplete legacy read cannot
// establish that there are no historical backups. HSCAN bounds transfer/parse
// work per page; the caller retains only records for the requested locations.
async function* scanFilesForDeletion(contextId) {
  if (!contextId) throw new Error('A scoped context is required for deletion');
  let cursor = '0';
  let count = 0;
  do {
    const page = await client.hscan(`FileStoreMap:ctx:${contextId}`, cursor, 'COUNT', 128);
    cursor = page[0];
    for (let i = 0; i < page[1].length; i += 2) {
      if (++count > 100000) throw new Error('Legacy deletion scan exceeds safety limit');
      const raw = page[1][i + 1];
      const record = JSON.parse(raw);
      if (!record || typeof record !== 'object' || Array.isArray(record)) {
        throw new Error('Invalid legacy deletion metadata');
      }
      yield [page[1][i], record, raw];
      if (count % 128 === 0) await new Promise(resolve => setImmediate(resolve));
    }
  } while (cursor !== '0');
}

async function commitDeletedFileRecord(contextId, key, expected, replacement) {
  const result = await client.eval(`-- catalog-compare-and-set
    if redis.call('HGET', KEYS[1], ARGV[1]) ~= ARGV[2] then return 0 end
    if ARGV[3] == '' then redis.call('HDEL', KEYS[1], ARGV[1])
    else redis.call('HSET', KEYS[1], ARGV[1], ARGV[3]) end
    return 1`, 1, `FileStoreMap:ctx:${contextId}`, key, expected,
    replacement ? JSON.stringify(replacement) : '');
  if (result !== 1) throw new Error('File metadata changed during deletion; retry required');
}

const getCachedValue = async (key) => {
  try {
    if (!key) return null;
    const value = await client.get(key);
    if (!value) return null;
    return JSON.parse(value);
  } catch {
    return null;
  }
};

const setCachedValue = async (key, value, ttlSeconds = 30) => {
  try {
    if (!key || value === undefined) return false;
    await client.set(key, JSON.stringify(value), "EX", ttlSeconds);
    return true;
  } catch {
    return false;
  }
};

const getFileStoreMap = async (hash, skipLazyCleanup = false, contextId = null) => {
  try {
    if (!hash) {
      return null;
    }

    // Try context-scoped map first if contextId is provided
    let value = null;
    if (contextId) {
      const contextMapKey = `FileStoreMap:ctx:${contextId}`;
      value = await client.hget(contextMapKey, hash);
      // If contextId is provided, do NOT fall back to unscoped map
      // This ensures proper context isolation and forces re-upload to current storage account
      if (!value) {
        return null;
      }
    } else {
      // No contextId - check unscoped map
      value = await client.hget("FileStoreMap", hash);
    }

    // Backwards compatibility for unscoped keys only:
    // If unscoped hash doesn't exist, fall back to legacy hash+container key (if still present).
    // SECURITY: Context-scoped lookups NEVER fall back - they must match exactly.
    if (!value && !contextId) {
      // Only allow fallback for unscoped keys (not context-scoped)
      // Context-scoped keys are security-isolated and must match exactly
      if (hash && !String(hash).includes(":")) {
        const defaultContainerName = getDefaultContainerName();
        const legacyKey = legacyContainerKey(hash, defaultContainerName);
        if (legacyKey) {
          value = await client.hget("FileStoreMap", legacyKey);
          if (value) {
            console.log(
              `Found legacy container-scoped key ${legacyKey} for hash ${hash}; migrating to unscoped key`,
            );
            // Migrate to unscoped key (we do NOT write legacy container-scoped keys)
            await client.hset("FileStoreMap", hash, value);
            // Delete the legacy key after migration
            await client.hdel("FileStoreMap", legacyKey);
            console.log(`Deleted legacy key ${legacyKey} after migration`);
          }
        }
      }
    }

    if (value) {
      try {
        // parse the value back to an object before returning
        const parsedValue = JSON.parse(value);

        // Lazy cleanup: check if file still exists when accessed (unless disabled)
        if (!skipLazyCleanup && (parsedValue?.url || parsedValue?.gcs)) {
          try {
            // Import StorageService here to avoid circular dependencies
            const { StorageService } = await import(
              "./services/storage/StorageService.js"
            );
            const storageService = new StorageService();

            let shouldRemove = false;
            let primaryExists = false;
            let gcsExists = false;

            // Check primary storage
            if (parsedValue?.url) {
              primaryExists = await storageService.fileExists(parsedValue.url);
              if (!primaryExists) {
                console.log(
                  `Lazy cleanup: Primary storage file missing for hash ${hash}: ${parsedValue.url}`,
                );
              }
            }

            // Check GCS backup if available
            if (parsedValue?.gcs && storageService.backupProvider) {
              gcsExists = await storageService.fileExists(parsedValue.gcs);
              if (gcsExists) {
                console.log(
                  `Lazy cleanup: GCS backup found for hash ${hash}, keeping entry`,
                );
              }
            }

            // Only remove if both primary and backup are missing
            if (!primaryExists && !gcsExists) {
              shouldRemove = true;
            }

            // Remove stale entry if both primary and backup are missing
            // Need to extract contextId from the key if it was scoped
            if (shouldRemove) {
              // Use contextId if available (passed to getFileStoreMap), otherwise
              // fall back to unscoped map. Context-scoped entries found without a
              // contextId cannot be cleaned up here.
              await removeFromFileStoreMap(hash, contextId || null);
              console.log(
                `Lazy cleanup: Removed stale cache entry for hash ${hash}`,
              );
              return null; // Return null since file no longer exists
            }
          } catch (error) {
            console.log(`Lazy cleanup error for hash ${hash}: ${error.message}`);
            // If cleanup fails, return the original value to avoid breaking functionality
          }
        }

        return parsedValue;
      } catch (error) {
        console.error(`Error parsing JSON: ${error}`);
        return value; // return original value if parsing failed
      }
    }
    return value;
  } catch (error) {
    console.error(`Error getting key from FileStoreMap: ${error}`);
    return null; // Return null or any default value indicating an error occurred
  }
};

// Function to remove key from "FileStoreMap" hash map
// If contextId is provided, removes from context-scoped map
// Otherwise removes from unscoped map
const removeFromFileStoreMap = async (hash, contextId = null) => {
  try {
    if (!hash) {
      return;
    }

    let result = 0;

    // First, try to delete from unscoped map
    if (!contextId) {
      result = await client.hdel("FileStoreMap", hash);
    }

    // Also try to delete from context-scoped map if contextId is provided
    if (contextId) {
      const contextMapKey = `FileStoreMap:ctx:${contextId}`;
      const contextResult = await client.hdel(contextMapKey, hash);
      if (contextResult > 0) {
        result = contextResult;
      }
    }

    if (result > 0) {
      console.log(`The hash ${hash} was removed successfully`);
    }

    // Always try to clean up legacy container-scoped entry as well.
    // This ensures we don't leave orphaned legacy keys behind.
    // Only attempt legacy cleanup if hash doesn't contain a colon
    if (!String(hash).includes(":")) {
      const defaultContainerName = getDefaultContainerName();
      const legacyKey = legacyContainerKey(hash, defaultContainerName);
      if (legacyKey) {
        const legacyResult = await client.hdel("FileStoreMap", legacyKey);
        if (legacyResult > 0) {
          console.log(`Removed legacy key ${legacyKey} successfully`);
        }
      }
    }

    if (result === 0) {
      console.log(`The hash ${hash} does not exist (may have been migrated or already deleted)`);
    }
  } catch (error) {
    console.error(`Error removing key from FileStoreMap: ${error}`);
  }
};

const cleanupRedisFileStoreMap = async (nDays = 1) => {
  const cleaned = [];
  try {
    const map = await getAllFileStoreMap();
    const nDaysAgo = new Date(Date.now() - nDays * 24 * 60 * 60 * 1000);

    for (const key in map) {
      const value = map[key];
      const timestamp = value?.timestamp ? new Date(value.timestamp) : null;
      if (!timestamp || timestamp.getTime() < nDaysAgo.getTime()) {
        // Remove the key from the "FileStoreMap" hash map
        await removeFromFileStoreMap(key);
        console.log(`Removed key ${key} from FileStoreMap`);
        cleaned.push(Object.assign({ hash: key }, value));
      }
    }
  } catch (error) {
    console.error(`Error cleaning FileStoreMap: ${error}`);
  } finally {
    // Cleanup code if needed
  }
  return cleaned;
};

// Age-based cleanup: removes old entries to prevent cache bloat
const cleanupRedisFileStoreMapAge = async (
  maxAgeDays = 7,
  maxEntriesToCheck = 10,
) => {
  const cleaned = [];
  try {
    const map = await getAllFileStoreMap();
    const maxAgeAgo = new Date(Date.now() - maxAgeDays * 24 * 60 * 60 * 1000);

    // Convert to array and sort by timestamp (oldest first)
    const entries = Object.entries(map)
      .filter(([_, value]) => {
        return Boolean(value?.timestamp);
      })
      .sort(([_, a], [__, b]) => {
        const timeA = new Date(a.timestamp).getTime();
        const timeB = new Date(b.timestamp).getTime();
        return timeA - timeB; // Oldest first
      })
      .slice(0, maxEntriesToCheck); // Only check the oldest N entries

    for (const [key, value] of entries) {
      const timestamp = new Date(value.timestamp);
      if (timestamp.getTime() < maxAgeAgo.getTime()) {
        await removeFromFileStoreMap(key);
        console.log(
          `Age cleanup: Removed old entry ${key} (age: ${Math.round((Date.now() - timestamp.getTime()) / (24 * 60 * 60 * 1000))} days)`,
        );
        cleaned.push(Object.assign({ hash: key }, value));
      }
    }
  } catch (error) {
    console.error(`Error during age-based cleanup: ${error}`);
  }

  return cleaned;
};

/**
 * Acquire a distributed lock for a given key
 * Uses Redis SETNX with expiration to ensure atomic lock acquisition
 * @param {string} lockKey - The key to lock
 * @param {number} ttlSeconds - Time to live in seconds (default: 300 = 5 minutes)
 * @returns {Promise<boolean>} True if lock was acquired, false if already locked
 */
const acquireLock = async (lockKey, ttlSeconds = 300) => {
  try {
    const lockName = `lock:${lockKey}`;
    // Use SET with NX (only set if not exists) and EX (expiration)
    // Returns 'OK' if lock was acquired, null if already locked
    const result = await client.set(lockName, "1", "EX", ttlSeconds, "NX");
    return result === "OK";
  } catch (error) {
    console.error(`Error acquiring lock for ${lockKey}:`, error);
    // Fail closed: callers must handle the case where the lock was NOT acquired
    // rather than proceeding unsafely without mutual exclusion
    return false;
  }
};

/**
 * Release a distributed lock for a given key
 * @param {string} lockKey - The key to unlock
 * @returns {Promise<void>}
 */
const releaseLock = async (lockKey) => {
  try {
    const lockName = `lock:${lockKey}`;
    await client.del(lockName);
  } catch (error) {
    console.error(`Error releasing lock for ${lockKey}:`, error);
    // Ignore errors - lock will expire naturally
  }
};

export {
  createRedisClientOptions,
  publishRequestProgress,
  setFileStoreMap,
  getFileStoreMap,
  removeFromFileStoreMap,
  getAllFilesForContext,
  scanFilesForDeletion,
  commitDeletedFileRecord,
  getCachedValue,
  setCachedValue,
  cleanupRedisFileStoreMap,
  cleanupRedisFileStoreMapAge,
  acquireLock,
  releaseLock,
  client,
};
