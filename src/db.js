/**
 * src/db.js
 * Initializes and exports the Firebase Admin SDK connection to Firestore.
 * Requires Google Application Default Credentials (ADC) to be present in the environment.
 */
import admin from 'firebase-admin';
import logger from './middleware/logger.js';

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVICE_ACCOUNT_PATH = path.join(__dirname, '../serviceAccountKey.json');
const LOCAL_DB_DIR = path.join(__dirname, '../data/local_db');

let firestore;
let isLocal = false;

try {
  if (fs.existsSync(SERVICE_ACCOUNT_PATH)) {
    const serviceAccount = JSON.parse(fs.readFileSync(SERVICE_ACCOUNT_PATH, 'utf8'));
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount)
    });
    firestore = admin.firestore();
    // Test connection briefly (optional, but let's assume it works until it fails)
    logger.info(`[Firebase] Admin SDK initialized (Project: Securascan-Cloud)`);
  } else {
    admin.initializeApp({
      credential: admin.credential.applicationDefault()
    });
    firestore = admin.firestore();
    logger.info('[Firebase] Admin SDK initialized via Application Default Credentials');
  }
} catch (error) {
  logger.warn(`[Firebase] Initialization failed: ${error.message}. Switching to Local JSON Mode.`);
  isLocal = true;
}

// ── Local JSON Database Mock (Day 3 "Emergency" Hack) ───────────────────────
const localDb = {
  collection: (colName) => {
    const colPath = path.join(LOCAL_DB_DIR, colName);
    if (!fs.existsSync(colPath)) fs.mkdirSync(colPath, { recursive: true });

    return {
      doc: (docId) => ({
        set: async (data) => {
          await fs.promises.writeFile(path.join(colPath, `${docId}.json`), JSON.stringify(data, null, 2));
          return true;
        },
        get: async () => {
          try {
            const content = await fs.promises.readFile(path.join(colPath, `${docId}.json`), 'utf-8');
            return { exists: true, data: () => JSON.parse(content) };
          } catch {
            return { exists: false, data: () => null };
          }
        },
        delete: async () => {
          try { await fs.promises.unlink(path.join(colPath, `${docId}.json`)); } catch {}
          return true;
        }
      }),
      where: (field, op, value) => ({
        get: async () => {
          const files = await fs.promises.readdir(colPath);
          const docs = [];
          for (const file of files) {
            const content = JSON.parse(await fs.promises.readFile(path.join(colPath, file), 'utf-8'));
            if (op === '==' && content[field] === value) docs.push({ data: () => content });
          }
          return { docs };
        }
      }),
      get: async () => {
        try {
          const files = (await fs.promises.readdir(colPath)).filter(f => f.endsWith('.json'));
          const docs = [];
          for (const file of files) {
            const content = JSON.parse(await fs.promises.readFile(path.join(colPath, file), 'utf-8'));
            docs.push({ data: () => content });
          }
          return { docs };
        } catch {
          return { docs: [] };
        }
      }
    };
  },
  batch: () => ({
    update: (docRef, data) => { /* simplified batch mock */ },
    commit: async () => true
  })
};

// Export the real DB or the local mock
export const db = isLocal ? localDb : new Proxy(firestore, {
  get(target, prop) {
    if (prop === 'collection') {
      return (name) => {
        const originalCol = target.collection(name);
        return new Proxy(originalCol, {
          get(colTarget, colProp) {
            const orig = colTarget[colProp];
            if (typeof orig === 'function') {
              return (...args) => {
                const result = orig.apply(colTarget, args);
                // If it's a promise (like .get() or .set()), catch Firestore errors and switch to local
                if (result instanceof Promise) {
                  return result.catch(err => {
                    if (err.message.includes('permission-denied') || err.message.includes('PERMISSION_DENIED') || err.message.includes('disabled')) {
                      logger.error(`[Firestore Error] ${err.message} -> Falling back to LOCAL DATA for collection "${name}"`);
                      return localDb.collection(name)[colProp](...args);
                    }
                    throw err;
                  });
                }
                return result;
              };
            }
            return orig;
          }
        });
      };
    }
    return target[prop];
  }
});
