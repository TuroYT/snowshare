/**
 * Encrypted metadata of end-to-end encrypted file shares (JSON, encrypted with the share key).
 * The server stores these as opaque `e2e1.…` strings and only sees neutral file names.
 */

/**
 * One file: real name, relative path (bulk shares), MIME type, plaintext size and the
 * header of its ciphertext (base64url). The header binds the metadata to that ciphertext:
 * a server swapping two encrypted files of a share is caught at decryption.
 */
export interface E2eFileMeta {
  n: string;
  p?: string;
  m: string;
  s: number;
  h: string;
}

/** Share level: the note, plus the file itself for a single-file share. */
export interface E2eShareMeta {
  note: string | null;
  file?: E2eFileMeta;
}
