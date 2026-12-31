/**
 * Keeps a computer from deleting a sync server's library because its own cloud storage is another one.
 * Remote names prove nothing: two computers can name one storage differently, and a name can move to
 * another storage. So the files are compared instead.
 */
import type { LibraryRawItem } from "../shared/types";

/** Below this, a library that is suddenly gone can be an ordinary cleanup. */
const MIN_FILES_TO_JUDGE = 10;

const isFile = (value: unknown): value is LibraryRawItem => {
  const file = value as LibraryRawItem | null;
  return typeof file?.Path === "string" && Boolean(file.Path) && !file.Path.startsWith("@local/");
};
/** The usable entries of a library that came from a server or from a saved queue. */
export const libraryFiles = (value: unknown): LibraryRawItem[] => (Array.isArray(value) ? value.filter(isFile) : []);

const nameAndSize = (file: LibraryRawItem) => `${file.Path.slice(file.Path.lastIndexOf("/") + 1)}|${Number(file.Size) || 0}`;

/** Two entries at one path. IDs decide when both have one, since a copy on another drive has its own. */
export function isSameFile(a: Pick<LibraryRawItem, "ID" | "Size">, b: Pick<LibraryRawItem, "ID" | "Size">): boolean {
  return a.ID && b.ID ? a.ID === b.ID : Number(a.Size) === Number(b.Size);
}

/**
 * For a storage that was never compared with this server: at least half of the server's files must be in
 * it, at the same place. A copy on another drive has the same names and sizes, but not the same file IDs.
 */
export function isServerStorage(server: readonly LibraryRawItem[], listing: readonly LibraryRawItem[]): boolean {
  const here = new Map(listing.map((file) => [file.Path, file]));
  const same = server.filter((file) => {
    const found = here.get(file.Path);
    return Boolean(found && isSameFile(file, found));
  }).length;
  return same * 2 >= server.length;
}

/**
 * For a storage that matched before: true when almost nothing of the library is left, as when the remote's
 * name now leads to another storage. Moved and renamed files count as still there.
 */
export function looksReplaced(server: readonly LibraryRawItem[], listing: readonly LibraryRawItem[]): boolean {
  if (server.length < MIN_FILES_TO_JUDGE) return false;
  const ids = new Set(listing.flatMap((file) => file.ID || []));
  const names = new Set(listing.map(nameAndSize));
  const left = server.filter((file) => (file.ID && ids.has(file.ID)) || names.has(nameAndSize(file))).length;
  return left * 10 < server.length;
}

let unchecked: () => boolean = () => false;
/** Set while sync runs. */
export function setStorageCheck(isUnchecked: (() => boolean) | null): void {
  unchecked = isUnchecked ?? (() => false);
}
/** True while deletes would reach a server whose library was not yet compared with this computer's storage. */
export function isStorageUnchecked(): boolean {
  return unchecked();
}
