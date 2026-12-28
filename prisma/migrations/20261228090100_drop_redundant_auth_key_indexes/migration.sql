-- Keduanya sudah tercakup index unique (session_id, category, key_id).
-- DropIndex
DROP INDEX "auth_keys_session_id_category_idx";

-- DropIndex
DROP INDEX "auth_keys_session_id_category_key_id_idx";
