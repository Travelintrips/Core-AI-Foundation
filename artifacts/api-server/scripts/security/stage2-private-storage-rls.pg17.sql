-- Illustrative private Storage object RLS contract. Run only in a disposable PostgreSQL 17 DB.
-- This is NOT a Supabase Storage migration and does not create/modify live storage objects.
\\set ON_ERROR_STOP on
CREATE ROLE storage_user_a NOLOGIN NOBYPASSRLS;
CREATE ROLE storage_user_b NOLOGIN NOBYPASSRLS;
CREATE ROLE storage_admin_test NOLOGIN NOBYPASSRLS;
CREATE SCHEMA storage;
CREATE TABLE storage.objects(id bigserial PRIMARY KEY,bucket_id text NOT NULL,name text NOT NULL,owner_id text NOT NULL,metadata jsonb NOT NULL DEFAULT '{}',UNIQUE(bucket_id,name));
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE storage.objects FORCE ROW LEVEL SECURITY;
GRANT USAGE ON SCHEMA storage TO storage_user_a,storage_user_b;
GRANT SELECT,INSERT,UPDATE,DELETE ON storage.objects TO storage_user_a,storage_user_b;
GRANT USAGE,SELECT ON SEQUENCE storage.objects_id_seq TO storage_user_a,storage_user_b;
INSERT INTO storage.objects(bucket_id,name,owner_id) VALUES ('payment-proofs-private','company-a/proof-1.pdf','user-a'),('payment-proofs-private','company-b/proof-2.pdf','user-b');
CREATE POLICY storage_user_a_read ON storage.objects FOR SELECT TO storage_user_a USING (bucket_id='payment-proofs-private' AND owner_id='user-a' AND name LIKE 'company-a/%');
CREATE POLICY storage_user_a_insert ON storage.objects FOR INSERT TO storage_user_a WITH CHECK (bucket_id='payment-proofs-private' AND owner_id='user-a' AND name LIKE 'company-a/%');
CREATE POLICY storage_user_a_update ON storage.objects FOR UPDATE TO storage_user_a USING (bucket_id='payment-proofs-private' AND owner_id='user-a' AND name LIKE 'company-a/%') WITH CHECK (bucket_id='payment-proofs-private' AND owner_id='user-a' AND name LIKE 'company-a/%');
CREATE POLICY storage_user_a_delete ON storage.objects FOR DELETE TO storage_user_a USING (bucket_id='payment-proofs-private' AND owner_id='user-a' AND name LIKE 'company-a/%');
CREATE POLICY storage_user_b_read ON storage.objects FOR SELECT TO storage_user_b USING (bucket_id='payment-proofs-private' AND owner_id='user-b' AND name LIKE 'company-b/%');
CREATE POLICY storage_user_b_insert ON storage.objects FOR INSERT TO storage_user_b WITH CHECK (bucket_id='payment-proofs-private' AND owner_id='user-b' AND name LIKE 'company-b/%');
CREATE POLICY storage_user_b_update ON storage.objects FOR UPDATE TO storage_user_b USING (bucket_id='payment-proofs-private' AND owner_id='user-b' AND name LIKE 'company-b/%') WITH CHECK (bucket_id='payment-proofs-private' AND owner_id='user-b' AND name LIKE 'company-b/%');
CREATE POLICY storage_user_b_delete ON storage.objects FOR DELETE TO storage_user_b USING (bucket_id='payment-proofs-private' AND owner_id='user-b' AND name LIKE 'company-b/%');
SET ROLE storage_user_a;
DO $$ DECLARE n int; BEGIN SELECT count(*) INTO n FROM storage.objects; IF n<>1 THEN RAISE EXCEPTION 'user A can read out-of-scope objects'; END IF; END $$;
DO $$ DECLARE n int; BEGIN UPDATE storage.objects SET owner_id='user-a' WHERE name='company-b/proof-2.pdf'; GET DIAGNOSTICS n=ROW_COUNT; IF n<>0 THEN RAISE EXCEPTION 'user A changed user B object'; END IF; END $$;
DO $$ BEGIN BEGIN INSERT INTO storage.objects(bucket_id,name,owner_id) VALUES ('payment-proofs-private','company-b/forged.pdf','user-b'); RAISE EXCEPTION 'cross-owner insert unexpectedly succeeded'; EXCEPTION WHEN insufficient_privilege THEN NULL; END; END $$;
INSERT INTO storage.objects(bucket_id,name,owner_id) VALUES ('payment-proofs-private','company-a/proof-3.pdf','user-a');
RESET ROLE;
SET ROLE storage_user_b;
DO $$ DECLARE n int; BEGIN SELECT count(*) INTO n FROM storage.objects; IF n<>1 THEN RAISE EXCEPTION 'user B can read out-of-scope objects'; END IF; END $$;
RESET ROLE;
SELECT current_setting('server_version') AS postgres_version,'PRIVATE_STORAGE_RLS_NEGATIVE_AND_POSITIVE_TESTS_PASS' AS result;
