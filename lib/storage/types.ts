export interface JsonStore<T> {
  load(): Promise<T>;
  save(value: T): Promise<void>;
}

export interface JsonStoreOptions<T> {
  defaults?: T;
  /**
   * Keep a `*.corrupt-*.json` copy before returning defaults (default true).
   * A read-only scope such as a project settings file opts out so an unreadable
   * file is ignored without adding artifacts to the user's repository.
   */
  preserveCorrupt?: boolean;
  /**
   * Called when the stored file could not be parsed, with the name of the copy
   * that holds the original bytes (or null when none was preserved).
   *
   * The store still returns `defaults`: a caller that can tell the user is
   * expected to, so a reset is reported instead of happening silently.
   */
  onCorrupt?: (backupName: string | null) => void;
}

export interface Storage {
  json<T>(name: string, options?: JsonStoreOptions<T>): JsonStore<T>;
}

export interface RawBackend {
  read(name: string): Promise<string | undefined>;
  write(name: string, content: string): Promise<void>;
}
