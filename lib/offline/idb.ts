// IndexedDB del aparato sin conexión (solo en navegadores emparejados: ver lib/offline/device.ts).
// Envoltorio mínimo con promesas, sin dependencias.

const DB_NAME = "ristemo-offline";
const DB_VERSION = 1;

export type StoreName = "device" | "snapshot" | "orders" | "queue" | "invoices";

let dbPromise: Promise<IDBDatabase> | null = null;

function promisify<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      // device y snapshot guardan un solo registro (clave "current")
      if (!db.objectStoreNames.contains("device")) db.createObjectStore("device");
      if (!db.objectStoreNames.contains("snapshot")) db.createObjectStore("snapshot");
      if (!db.objectStoreNames.contains("orders")) db.createObjectStore("orders", { keyPath: "uid" });
      if (!db.objectStoreNames.contains("queue")) db.createObjectStore("queue", { keyPath: "seq", autoIncrement: true });
      if (!db.objectStoreNames.contains("invoices")) db.createObjectStore("invoices", { keyPath: "uid" });
    };
    req.onsuccess = () => {
      const db = req.result;
      // Si otra pestaña borra la base, se cierra esta conexión para no bloquearla.
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

async function store(name: StoreName, mode: IDBTransactionMode) {
  const db = await openDb();
  return db.transaction(name, mode).objectStore(name);
}

export async function idbGet<T>(name: StoreName, key: IDBValidKey): Promise<T | undefined> {
  return promisify((await store(name, "readonly")).get(key)) as Promise<T | undefined>;
}

export async function idbPut(name: StoreName, value: unknown, key?: IDBValidKey): Promise<void> {
  await promisify((await store(name, "readwrite")).put(value, key));
}

export async function idbCount(name: StoreName): Promise<number> {
  return promisify((await store(name, "readonly")).count());
}

/** Borra la base entera del aparato. */
export async function deleteDb(): Promise<void> {
  if (dbPromise) {
    (await dbPromise.catch(() => null))?.close();
    dbPromise = null;
  }
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = req.onerror = req.onblocked = () => resolve();
  });
}

export async function idbGetAll<T>(name: StoreName): Promise<T[]> {
  return promisify((await store(name, "readonly")).getAll()) as Promise<T[]>;
}

export async function idbDelete(name: StoreName, key: IDBValidKey | IDBKeyRange): Promise<void> {
  await promisify((await store(name, "readwrite")).delete(key));
}

/** Varios cambios en una sola transacción: o se guardan todos o ninguno. */
export async function idbTransaction(names: StoreName[], fn: (stores: Record<StoreName, IDBObjectStore>) => void): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(names, "readwrite");
  const stores = Object.fromEntries(names.map((n) => [n, tx.objectStore(n)])) as Record<StoreName, IDBObjectStore>;
  fn(stores);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("Transacción cancelada"));
  });
}
