-- CONCURRENTLY supaya penulisan pesan tidak terblokir. Harus satu-satunya
-- statement di file ini karena tidak boleh berjalan di dalam transaksi.
-- CreateIndex
CREATE INDEX CONCURRENTLY "messages_session_id_created_at_idx" ON "messages"("session_id", "created_at");
