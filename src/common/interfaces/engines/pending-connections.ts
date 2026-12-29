/** Koneksi yang sudah dibuka tetapi belum terdaftar di ConnectorRegistry */
export class PendingConnection {
  stopped = false;
  /** Gagal, tetapi tetap dilacak karena browsernya mungkin masih terbuka */
  failed = false;
  /** Selesai saat koneksi dihentikan, supaya connect() tidak terus menunggu */
  readonly whenStopped: Promise<void>;
  private signal!: () => void;

  constructor(
    private readonly close: () => Promise<unknown>,
    private readonly isAlive: () => boolean,
  ) {
    this.whenStopped = new Promise((resolve) => (this.signal = resolve));
  }

  get active(): boolean {
    return !this.failed && this.isAlive();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.signal();
    await this.close();
  }
}

/**
 * Pelacakan browser yang masih menunggu scan QR (WWebJS/WPPConnect), supaya
 * stop() bisa menutupnya walau connector belum ada.
 */
export class PendingConnections {
  private readonly items = new Map<string, Set<PendingConnection>>();

  add(
    sessionId: string,
    close: () => Promise<unknown>,
    isAlive: () => boolean = () => true,
  ): PendingConnection {
    const pending = new PendingConnection(close, isAlive);
    const current = this.items.get(sessionId) ?? new Set<PendingConnection>();
    this.items.set(sessionId, current.add(pending));
    return pending;
  }

  has(sessionId: string): boolean {
    return this.items.has(sessionId);
  }

  /** Apakah ada koneksi yang masih menunggu scan QR atau login */
  isActive(sessionId: string): boolean {
    return [...(this.items.get(sessionId) ?? [])].some((p) => p.active);
  }

  /** Tutup koneksi yang gagal atau browsernya sudah mati */
  async closeFailed(sessionId: string): Promise<void> {
    const failed = [...(this.items.get(sessionId) ?? [])].filter(
      (p) => !p.active,
    );
    failed.forEach((p) => this.remove(sessionId, p));
    await Promise.allSettled(failed.map((p) => p.stop()));
  }

  remove(sessionId: string, pending: PendingConnection): void {
    const current = this.items.get(sessionId);
    if (current?.delete(pending) && current.size === 0) {
      this.items.delete(sessionId);
    }
  }

  /** Hentikan semua koneksi session; return error penutupan kalau ada */
  async stop(sessionId: string): Promise<unknown[]> {
    const current = [...(this.items.get(sessionId) ?? [])];
    this.items.delete(sessionId);
    const results = await Promise.allSettled(current.map((p) => p.stop()));
    return results
      .filter((r) => r.status === 'rejected')
      .map((r): unknown => r.reason);
  }
}
