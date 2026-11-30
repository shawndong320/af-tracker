// Persistence: the whole app state is one small JSON object.
// Primary store is IndexedDB; falls back to localStorage, then to memory.

const DB_NAME = 'af-tracker';
const KEY = 'state';
let mode = 'indexeddb';
let memory = null;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const r = db.transaction('kv', 'readonly').objectStore('kv').get(KEY);
    r.onsuccess = () => resolve(r.result || null);
    r.onerror = () => reject(r.error);
  });
}

async function idbSet(value) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(value, KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function load() {
  try {
    const v = await idbGet();
    mode = 'indexeddb';
    return v;
  } catch {
    try {
      const raw = localStorage.getItem('af-tracker:' + KEY);
      mode = 'localstorage';
      return raw ? JSON.parse(raw) : null;
    } catch {
      mode = 'memory';
      return memory;
    }
  }
}

export async function save(state) {
  const plain = JSON.parse(JSON.stringify(state));
  if (mode === 'indexeddb') {
    try { await idbSet(plain); return; } catch { mode = 'localstorage'; }
  }
  if (mode === 'localstorage') {
    try { localStorage.setItem('af-tracker:' + KEY, JSON.stringify(plain)); return; } catch { mode = 'memory'; }
  }
  memory = plain;
}

export function storageMode() { return mode; }

export async function requestPersistence() {
  try {
    if (navigator.storage && navigator.storage.persist) return await navigator.storage.persist();
  } catch { /* ignore */ }
  return false;
}
