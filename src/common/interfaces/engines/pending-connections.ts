/** Koneksi yang sudah dibuka tetapi belum terdaftar di ConnectorRegistry */
export class PendingConnection {
  stopped = false;
  /** Selesai saat koneksi dihentikan, supaya connect() tidak terus menunggu */
  readonly whenStopped: Promise<void>;
  private signal!: () => void;

  constructor(private readonly close: () => Promise<unknown>) {
    this.whenStopped = new Promise((resolve) => (this.signal = resolve));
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

  add(sessionId: string, close: () => Promise<unknown>): PendingConnection {
    const pending = new PendingConnection(close);
    const current = this.items.get(sessionId) ?? new Set<PendingConnection>();
    this.items.set(sessionId, current.add(pending));
    return pending;
  }

  has(sessionId: string): boolean {
    return this.items.has(sessionId);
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
