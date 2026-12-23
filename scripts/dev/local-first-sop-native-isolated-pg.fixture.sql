\set ON_ERROR_STOP on
DO $$ BEGIN IF current_database() !~ '^cst_sop_native_qa_[a-f0-9]{8,32}$' THEN RAISE EXCEPTION 'SOP_NATIVE_ISOLATED_DATABASE_REQUIRED'; END IF; END $$;
CREATE ROLE sop_test_producer LOGIN;
CREATE ROLE sop_test_receiver LOGIN;
GRANT USAGE ON SCHEMA sop_native_qa TO sop_test_producer,sop_test_receiver;
GRANT EXECUTE ON FUNCTION sop_native_qa.lookup_credential(text),sop_native_qa.read_binding(text),sop_native_qa.read_authority(text,text,text),sop_native_qa.commit_receipt(jsonb,jsonb,text) TO sop_test_producer;
GRANT EXECUTE ON FUNCTION sop_native_qa.read_internal_receipt(text),sop_native_qa.read_receiver_receipt(text,text,text,integer) TO sop_test_receiver;
INSERT INTO sop_native_qa.credential VALUES
('p',repeat('a',64),1,'producer',true,sop_native_qa.clock_ms()+600000),
('r',repeat('b',64),1,'receiver',true,sop_native_qa.clock_ms()+600000);
INSERT INTO sop_native_qa.binding VALUES ('p',1,'j','e','producer-native','identity-p'),('r',1,'j','e','receiver-native','identity-r');
INSERT INTO sop_native_qa.authority(ctx)
SELECT jsonb_build_object('jobId','j','eventId','e','executorId','producer-native','credentialId','p','credentialGeneration',1,'credentialExpiresAtMs',expires_at_ms,'nativeIdentityRef','identity-p','environment','CST-DEV','approvedActions',jsonb_build_array('read'),'activeExecutorCount',1,'leaseFence',9,'leaseIssuedAtMs',sop_native_qa.clock_ms()-1000,'leaseExpiresAtMs',sop_native_qa.clock_ms()+300000,'policyCommit',repeat('c',40)) FROM sop_native_qa.credential WHERE id='p';
SET ROLE sop_test_producer;
DO $$ DECLARE ctx jsonb; e jsonb; BEGIN
 IF sop_native_qa.lookup_credential(repeat('a',64))->>'id' IS DISTINCT FROM 'p' OR sop_native_qa.lookup_credential(repeat('d',64)) IS NOT NULL THEN RAISE EXCEPTION 'lookup'; END IF;
 RAISE NOTICE 'PASS lookup';
 IF sop_native_qa.read_authority('wrong','e','p') IS NOT NULL OR sop_native_qa.read_authority('j','e','r') IS NOT NULL THEN RAISE EXCEPTION 'scope'; END IF;
 RAISE NOTICE 'PASS scope';
 ctx:=sop_native_qa.read_authority('j','e','p');
 IF ctx IS NULL THEN RAISE EXCEPTION 'authority'; END IF;
 e:=jsonb_build_object('jobId','j','eventId','e','executorId','producer-native','leaseFence',9,'policyCommit',repeat('c',40));
 IF sop_native_qa.commit_receipt(ctx-'nowMs',e,repeat('d',64)) IS DISTINCT FROM 'conflict' THEN RAISE EXCEPTION 'missing time'; END IF;
 RAISE NOTICE 'PASS missing time';
 IF sop_native_qa.commit_receipt(ctx||'{"leaseFence":8}',e,repeat('d',64)) IS DISTINCT FROM 'conflict' THEN RAISE EXCEPTION 'stale fence'; END IF;
 RAISE NOTICE 'PASS stale fence';
 IF sop_native_qa.commit_receipt(ctx,e||'{"eventId":"other"}',repeat('d',64)) IS DISTINCT FROM 'conflict' THEN RAISE EXCEPTION 'wrong event'; END IF;
 RAISE NOTICE 'PASS wrong event';
 IF sop_native_qa.commit_receipt(ctx,e,repeat('d',64)) IS DISTINCT FROM 'inserted' THEN RAISE EXCEPTION 'insert'; END IF;
 RAISE NOTICE 'PASS durable insert';
 IF sop_native_qa.commit_receipt(ctx,e,repeat('d',64)) IS DISTINCT FROM 'duplicate' OR sop_native_qa.commit_receipt(ctx,e,repeat('e',64)) IS DISTINCT FROM 'conflict' THEN RAISE EXCEPTION 'replay'; END IF;
 RAISE NOTICE 'PASS replay';
END $$;
RESET ROLE;
SET ROLE sop_test_receiver;
DO $$ BEGIN
 IF sop_native_qa.read_receiver_receipt('e','j','r',1)->>'fingerprint' IS DISTINCT FROM repeat('d',64) OR sop_native_qa.read_internal_receipt('e')->>'fingerprint' IS DISTINCT FROM repeat('d',64) THEN RAISE EXCEPTION 'readback'; END IF;
 RAISE NOTICE 'PASS independent role readback';
 IF sop_native_qa.read_receiver_receipt('e','wrong','r',1) IS NOT NULL OR sop_native_qa.read_receiver_receipt('e','j','r',2) IS NOT NULL OR sop_native_qa.read_receiver_receipt('e','j','p',1) IS NOT NULL THEN RAISE EXCEPTION 'receiver scope'; END IF;
 RAISE NOTICE 'PASS receiver scope';
 IF has_function_privilege(current_user,'sop_native_qa.commit_receipt(jsonb,jsonb,text)','EXECUTE') OR has_table_privilege(current_user,'sop_native_qa.receipt','INSERT') THEN RAISE EXCEPTION 'receiver write'; END IF;
 RAISE NOTICE 'PASS receiver cannot write';
END $$;
RESET ROLE;
UPDATE sop_native_qa.credential SET active=false WHERE id='r';
SET ROLE sop_test_receiver;
DO $$ BEGIN
 IF sop_native_qa.read_receiver_receipt('e','j','r',1) IS NOT NULL THEN RAISE EXCEPTION 'revoked receiver'; END IF;
 RAISE NOTICE 'PASS revoked receiver';
END $$;
RESET ROLE;
UPDATE sop_native_qa.credential SET generation=2 WHERE id='p';
SET ROLE sop_test_producer;
DO $$ BEGIN
 IF sop_native_qa.read_binding('p') IS NOT NULL OR sop_native_qa.read_authority('j','e','p') IS NOT NULL THEN RAISE EXCEPTION 'rotated producer'; END IF;
 RAISE NOTICE 'PASS rotated producer';
END $$;
RESET ROLE;
SELECT (count(*)=1) AS exactly_one_receipt FROM sop_native_qa.receipt;
