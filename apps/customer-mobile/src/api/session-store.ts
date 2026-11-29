/**
 * Tokens (CLAUDE.md, Phase 4 plan): the access token lives in memory only; the refresh token is
 * kept in the phone's secure store (Keychain / Keystore) and removed at logout.
 */
export interface SecureStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

const REFRESH_KEY = 'aurelius.refresh-token.v1';

export interface Tokens {
  access_token: string;
  refresh_token: string;
}

export class SessionStore {
  private access: string | null = null;
  private listeners = new Set<(signedIn: boolean) => void>();

  constructor(private readonly storage: SecureStorage) {}

  get accessToken(): string | null {
    return this.access;
  }

  async save(tokens: Tokens): Promise<void> {
    this.access = tokens.access_token;
    await this.storage.set(REFRESH_KEY, tokens.refresh_token);
    this.emit(true);
  }

  refreshToken(): Promise<string | null> {
    return this.storage.get(REFRESH_KEY);
  }

  async clear(): Promise<void> {
    this.access = null;
    await this.storage.remove(REFRESH_KEY);
    this.emit(false);
  }

  onChange(listener: (signedIn: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(signedIn: boolean): void {
    for (const l of this.listeners) l(signedIn);
  }
}
