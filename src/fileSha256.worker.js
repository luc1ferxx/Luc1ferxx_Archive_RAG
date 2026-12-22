import { fileSha256 } from "./fileSha256";

self.onmessage = async ({ data: { file, chunkSize } }) => {
  try {
    self.postMessage({ digest: await fileSha256(file, chunkSize) });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
