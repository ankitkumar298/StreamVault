const DB_NAME = 'streamvault_db';
const STORE_NAME = 'thumbs';

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveThumbBlob(url, blob) {
  if (!url || !blob) return;
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(blob, url);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // ignore storage quota / private mode errors
  }
}

export async function loadThumbUrls(urls) {
  const result = {};
  if (!Array.isArray(urls) || urls.length === 0) return result;
  try {
    const db = await openDb();
    await new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      let pending = urls.length;
      for (const url of urls) {
        const req = store.get(url);
        req.onsuccess = () => {
          if (req.result instanceof Blob) {
            result[url] = URL.createObjectURL(req.result);
          }
          pending--;
          if (pending === 0) resolve();
        };
        req.onerror = () => {
          pending--;
          if (pending === 0) resolve();
        };
      }
    });
    db.close();
  } catch {
    // ignore
  }
  return result;
}

export async function clearAllThumbs() {
  try {
    const db = await openDb();
    await new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    db.close();
  } catch {
    // ignore
  }
}

export async function deleteThumbBlobs(urls) {
  if (!Array.isArray(urls) || urls.length === 0) return;
  try {
    const db = await openDb();
    await new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const u of urls) {
        store.delete(u);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    db.close();
  } catch {
    // ignore
  }
}

export function captureVideoWebpBlob(videoEl, canvasRef) {
  return new Promise((resolve) => {
    if (!videoEl || videoEl.readyState < 2 || videoEl.videoWidth <= 0) {
      resolve(null);
      return;
    }
    try {
      if (!canvasRef.current) {
        const c = document.createElement('canvas');
        c.width = 240;
        c.height = 135;
        canvasRef.current = c;
      }
      const canvas = canvasRef.current;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(videoEl, 0, 0, 240, 135);

      // Reject pure-black fade-in / transition frames
      const imgData = ctx.getImageData(0, 0, 240, 135).data;
      let sumLuma = 0;
      let samples = 0;
      for (let i = 0; i < imgData.length; i += 64) {
        sumLuma += 0.299 * imgData[i] + 0.587 * imgData[i + 1] + 0.114 * imgData[i + 2];
        samples++;
      }
      const avgLuma = samples > 0 ? sumLuma / samples : 0;
      if (avgLuma < 14) {
        resolve(null);
        return;
      }

      canvas.toBlob(
        (blob) => {
          if (blob) {
            resolve(blob);
          } else {
            canvas.toBlob((jpgBlob) => resolve(jpgBlob || null), 'image/jpeg', 0.65);
          }
        },
        'image/webp',
        0.65
      );
    } catch {
      resolve(null);
    }
  });
}
