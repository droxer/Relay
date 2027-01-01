/** Reads bytes as a `data:` URL of the given type. Not an object URL: those
 *  must be revoked, and a revoke tied to an effect cleanup fires under Strict
 *  Mode's double-invoke while the frame is still showing it. */
export function blobToDataUrl(blob: Blob, type: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the file."));
    reader.readAsDataURL(new Blob([blob], { type }));
  });
}
