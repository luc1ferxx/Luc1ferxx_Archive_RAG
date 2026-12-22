import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

const readSlice = (blob) => {
  if (blob.arrayBuffer) return blob.arrayBuffer();

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
};

export const fileSha256 = async (file, chunkSize) => {
  const hash = sha256.create();
  for (let offset = 0; offset < file.size; offset += chunkSize) {
    const bytes = await readSlice(file.slice(offset, offset + chunkSize));
    hash.update(new Uint8Array(bytes));
  }
  return bytesToHex(hash.digest());
};
