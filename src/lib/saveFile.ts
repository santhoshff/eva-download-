interface AndroidEvaBridge {
  beginSave?: (fileName: string, mimeType: string) => string;
  appendSaveChunk?: (token: string, base64Chunk: string) => boolean;
  finishSave?: (token: string) => string;
  abortSave?: (token: string) => void;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, i + step);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * Saves a Blob to the user's device:
 * 1) Inside the Eva Android APK, streams chunks directly to Downloads/Eva via AndroidEvaBridge.
 * 2) In modern desktop browsers, uses showSaveFilePicker when available.
 * 3) Falls back to standard browser <a download> anchor.
 */
export async function saveBlob(blob: Blob, fileName: string): Promise<void> {
  const w = window as Window & {
    AndroidEvaBridge?: AndroidEvaBridge;
    showSaveFilePicker?: (o: { suggestedName: string }) => Promise<{
      createWritable: () => Promise<{
        write: (b: Blob) => Promise<void>;
        close: () => Promise<void>;
      }>;
    }>;
  };

  const bridge = w.AndroidEvaBridge;
  if (bridge?.beginSave && bridge?.appendSaveChunk && bridge?.finishSave) {
    const token = bridge.beginSave(fileName, blob.type || "application/octet-stream");
    if (!token) throw new Error("Could not open Downloads folder on Android.");
    try {
      const CHUNK_SIZE = 256 * 1024;
      for (let offset = 0; offset < blob.size; offset += CHUNK_SIZE) {
        const buf = await blob.slice(offset, offset + CHUNK_SIZE).arrayBuffer();
        const ok = bridge.appendSaveChunk(token, uint8ToBase64(new Uint8Array(buf)));
        if (!ok) throw new Error("Failed while writing file to Android Downloads.");
      }
      bridge.finishSave(token);
      return;
    } catch (err) {
      bridge.abortSave?.(token);
      throw err;
    }
  }

  if (w.showSaveFilePicker) {
    try {
      const handle = await w.showSaveFilePicker({ suggestedName: fileName });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return;
    } catch (e) {
      if ((e as Error).name === "AbortError") throw e;
    }
  }

  const href = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = href;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}
