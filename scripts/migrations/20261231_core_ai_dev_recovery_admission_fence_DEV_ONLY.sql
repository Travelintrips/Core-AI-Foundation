-- SOURCE-ONLY CST-DEV: project xssrfshdrtdfupgqwfdw, PR2085.
-- Apply ONLY via existing authorized DEV custodian migration path.
-- External project identity and exact-head review are prerequisites.
-- Installation is INACTIVE. No live activation or release authorization.
BEGIN;
SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '10s';

DO $guard$
DECLARE target text; runtime_oid oid; owner_oid oid;
BEGIN
  SELECT oid INTO runtime_oid FROM pg_catalog.pg_roles
    WHERE rolname='aicore_dev_runtime' AND NOT rolsuper AND NOT rolbypassrls;
  SELECT oid INTO owner_oid FROM pg_catalog.pg_roles WHERE rolname=current_user;
  IF current_user <> 'postgres' OR runtime_oid IS NULL OR runtime_oid=owner_oid OR pg_catalog.pg_has_role(runtime_oid,owner_oid,'MEMBER') THEN
    RAISE EXCEPTION 'RECOVERY_ADMISSION_MIGRATION_ROLE_UNVERIFIED';
  END IF;
  FOREACH target IN ARRAY ARRAY[
    'ai_jobs','ai_coding_tasks','ai_coding_runs','ai_coding_autonomous_tasks',
    'ai_coding_bridge_commands','gpt02_canonical_publication_intents','ai_workflow_executions'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='ai_platform' AND c.relname=target AND c.relkind='r'
        AND c.relowner=owner_oid AND c.relrowsecurity
    ) THEN
      RAISE EXCEPTION 'RECOVERY_ADMISSION_RELATION_UNVERIFIED:%', target;
    END IF;
    IF pg_catalog.has_table_privilege(runtime_oid,
       pg_catalog.to_regclass('ai_platform.'||target), 'TRUNCATE,TRIGGER') THEN
      RAISE EXCEPTION 'RECOVERY_ADMISSION_RUNTIME_DDL_UNEXPECTED:%',target;
    END IF;
  END LOOP;
END
$guard$;

CREATE TABLE ai_platform.dev_recovery_admission_fence (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  generation bigint NOT NULL DEFAULT 0 CHECK (generation>=0),
  active boolean NOT NULL DEFAULT false,
  attempt text,
  changed_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  CHECK ((active AND attempt IS NOT NULL AND attempt ~ '^[a-f0-9]{32}$')
      OR (NOT active AND attempt IS NULL))
);
INSERT INTO ai_platform.dev_recovery_admission_fence(singleton) VALUES(true);
REVOKE ALL ON ai_platform.dev_recovery_admission_fence FROM PUBLIC, aicore_dev_runtime;
ALTER TABLE ai_platform.dev_recovery_admission_fence ENABLE ROW LEVEL SECURITY;

-- Actual catalog readback, not an external/global fence receipt.
-- A custodian must recheck before each cutover step under the existing
-- host release lock. Privileged owner mutations are outside this guard.
CREATE FUNCTION ai_platform.dev_recovery_admission_assert_layout()
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE found_count integer;
BEGIN
  SELECT count(*) INTO found_count FROM pg_catalog.pg_trigger t
    JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
    JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='ai_platform' AND c.relname IN (
      'ai_jobs','ai_coding_tasks','ai_coding_runs','ai_coding_autonomous_tasks',
      'ai_coding_bridge_commands','gpt02_canonical_publication_intents','ai_workflow_executions')
      AND t.tgfoid='ai_platform.dev_recovery_admission_guard()'::regprocedure
      AND t.tgenabled='A' AND NOT t.tgisinternal AND t.tgqual IS NULL
      AND t.tgnargs=0 AND t.tgattr::text='' AND t.tgconstraint=0
      AND ((t.tgname='dev_recovery_admission_row' AND t.tgtype=31)
        OR (t.tgname='dev_recovery_admission_truncate' AND t.tgtype=34));
  IF found_count<>14 THEN
    RAISE EXCEPTION 'RECOVERY_ADMISSION_LAYOUT_UNVERIFIED';
  END IF;
END $$;

-- Owner only; exact generation + attempt. No unlock on disconnect.
CREATE FUNCTION ai_platform.dev_recovery_admission_activate(expected_generation bigint, requested_attempt text)
RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE cur ai_platform.dev_recovery_admission_fence%ROWTYPE;
BEGIN
  IF requested_attempt IS NULL OR requested_attempt !~ '^[a-f0-9]{32}$'
     OR expected_generation IS NULL THEN
    RAISE EXCEPTION 'RECOVERY_ADMISSION_ACTIVATION_INPUT';
  END IF;
  PERFORM ai_platform.dev_recovery_admission_assert_layout();
  SELECT * INTO STRICT cur FROM ai_platform.dev_recovery_admission_fence
    WHERE singleton FOR UPDATE NOWAIT;
  IF cur.active OR cur.generation<>expected_generation THEN
    RAISE EXCEPTION 'RECOVERY_ADMISSION_ACTIVATION_CONTEXT';
  END IF;
  UPDATE ai_platform.dev_recovery_admission_fence
    SET active=true,attempt=requested_attempt,generation=cur.generation+1,changed_at=clock_timestamp()
    WHERE singleton;
  RETURN cur.generation+1;
END $$;

CREATE FUNCTION ai_platform.dev_recovery_admission_release(expected_generation bigint, requested_attempt text)
RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE cur ai_platform.dev_recovery_admission_fence%ROWTYPE;
BEGIN
  IF requested_attempt IS NULL OR expected_generation IS NULL THEN
    RAISE EXCEPTION 'RECOVERY_ADMISSION_RELEASE_INPUT';
  END IF;
  SELECT * INTO STRICT cur FROM ai_platform.dev_recovery_admission_fence
    WHERE singleton FOR UPDATE NOWAIT;
  IF NOT cur.active OR cur.generation<>expected_generation OR cur.attempt<>requested_attempt THEN
    RAISE EXCEPTION 'RECOVERY_ADMISSION_RELEASE_CONTEXT';
  END IF;
  UPDATE ai_platform.dev_recovery_admission_fence
    SET active=false,attempt=NULL,generation=cur.generation+1,changed_at=clock_timestamp()
    WHERE singleton;
  RETURN cur.generation+1;
END $$;
CREATE FUNCTION ai_platform.dev_recovery_admission_readback(expected_generation bigint, requested_attempt text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE cur ai_platform.dev_recovery_admission_fence%ROWTYPE;
BEGIN
  PERFORM ai_platform.dev_recovery_admission_assert_layout();
  SELECT * INTO STRICT cur FROM ai_platform.dev_recovery_admission_fence
    WHERE singleton FOR SHARE;
  IF expected_generation IS NULL OR requested_attempt IS NULL OR NOT cur.active
     OR cur.generation<>expected_generation OR cur.attempt<>requested_attempt THEN
    RAISE EXCEPTION 'RECOVERY_ADMISSION_READBACK_CONTEXT';
  END IF;
  RETURN jsonb_build_object('scope','CST_DEV_ENUMERATED_PERSISTENT_ADMISSION_ONLY',
    'generation',cur.generation,'attempt',cur.attempt,'active',cur.active,
    'verified_triggers',14,'complete_admission_coverage',false);
END $$;
REVOKE ALL ON FUNCTION ai_platform.dev_recovery_admission_activate(bigint,text),
  ai_platform.dev_recovery_admission_release(bigint,text),
  ai_platform.dev_recovery_admission_assert_layout(),
  ai_platform.dev_recovery_admission_readback(bigint,text) FROM PUBLIC,aicore_dev_runtime;

-- Definer operation limited to a locked read of private singleton.
-- Shared row lock stays until commit, so activation cannot race writers.
CREATE FUNCTION ai_platform.dev_recovery_admission_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  fenced boolean; old_row jsonb; new_row jsonb;
  old_status text; new_status text; mutable_fields text[];
  old_md jsonb; new_md jsonb;
  old_passive boolean := false; new_passive boolean := false;
BEGIN
  IF TG_TABLE_SCHEMA <> 'ai_platform' OR TG_TABLE_NAME NOT IN (
     'ai_jobs','ai_coding_tasks','ai_coding_runs','ai_coding_autonomous_tasks',
     'ai_coding_bridge_commands','gpt02_canonical_publication_intents','ai_workflow_executions') THEN
    RAISE EXCEPTION 'RECOVERY_ADMISSION_TRIGGER_SCOPE';
  END IF;
  SELECT active INTO STRICT fenced FROM ai_platform.dev_recovery_admission_fence
    WHERE singleton FOR SHARE;
  IF NOT fenced THEN
    IF TG_OP='DELETE' THEN RETURN OLD;
    ELSIF TG_OP='TRUNCATE' THEN RETURN NULL;
    ELSE RETURN NEW;
    END IF;
  END IF;
  IF TG_OP IN ('DELETE','TRUNCATE') THEN
    RAISE EXCEPTION 'RECOVERY_ADMISSION_DELETION_FENCED' USING ERRCODE='55000';
  END IF;
  new_row := to_jsonb(NEW);
  IF TG_OP='UPDATE' THEN old_row := to_jsonb(OLD); END IF;
  IF TG_TABLE_NAME='ai_coding_bridge_commands' THEN
    new_md := new_row->'metadata_json'; old_md := old_row->'metadata_json';
    -- Only explicit passive binding, no assignment or claim fields.
    new_passive := COALESCE(new_row->>'command_type'='EVENT_BINDING'
       AND new_row->>'source' IN ('chatgpt-mcp-events','ai-core-task-lifecycle','ai-core-chat-direct-event')
       AND jsonb_typeof(new_md)='object' AND new_md->'passiveEventBinding'='true'::jsonb
       AND NOT (new_md ?| ARRAY['assignedClientId','claimToken','claimedBy','claimLeaseExpiresAt','claimedAt'])
       AND new_row->>'status' IN ('RECEIVED','COMPLETED','FAILED','CANCELLED'),false);
    old_passive := COALESCE(old_row->>'command_type'='EVENT_BINDING'
       AND old_row->>'source' IN ('chatgpt-mcp-events','ai-core-task-lifecycle','ai-core-chat-direct-event')
       AND jsonb_typeof(old_md)='object' AND old_md->'passiveEventBinding'='true'::jsonb
       AND NOT (old_md ?| ARRAY['assignedClientId','claimToken','claimedBy','claimLeaseExpiresAt','claimedAt'])
       AND old_row->>'status' IN ('RECEIVED','COMPLETED','FAILED','CANCELLED'),false);
    IF new_passive AND TG_OP='INSERT' AND new_row->>'status'='RECEIVED' THEN RETURN NEW; END IF;
    IF old_passive AND new_passive AND TG_OP='UPDATE'
       AND (old_row-ARRAY['status','processed_at','updated_at','metadata_json']) =
           (new_row-ARRAY['status','processed_at','updated_at','metadata_json'])
       AND old_md=new_md THEN RETURN NEW; END IF;
  END IF;
  IF TG_OP='INSERT' THEN
    RAISE EXCEPTION 'RECOVERY_ADMISSION_INSERT_FENCED' USING ERRCODE='55000';
  END IF;
  IF new_row=old_row THEN RETURN NEW; END IF;

  IF TG_TABLE_NAME='gpt02_canonical_publication_intents' THEN
    IF old_row->>'state'='CLAIMED' AND new_row->>'state'='VERIFIED'
       AND (old_row-ARRAY['state','verified_at'])=(new_row-ARRAY['state','verified_at']) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'RECOVERY_ADMISSION_PUBLICATION_FENCED' USING ERRCODE='55000';
  END IF;
  old_status := upper(old_row->>'status'); new_status := upper(new_row->>'status');
  -- Existing valid lease renewal only. Same-status re-claim changes token
  -- and must be denied; expiry must still be live and bounded.
  IF TG_TABLE_NAME='ai_coding_bridge_commands'
     AND old_status='PROCESSING' AND new_status='PROCESSING'
     AND old_md->>'claimToken' IS NOT NULL AND old_md->>'assignedClientId' IS NOT NULL
     AND old_md->>'claimedBy'=old_md->>'assignedClientId'
     AND (old_row-ARRAY['metadata_json','updated_at'])=(new_row-ARRAY['metadata_json','updated_at'])
     AND (old_md-'claimLeaseExpiresAt')=(new_md-'claimLeaseExpiresAt')
     AND (old_md->>'claimLeaseExpiresAt')::timestamptz>statement_timestamp()
     AND (new_md->>'claimLeaseExpiresAt')::timestamptz>statement_timestamp()
     AND (new_md->>'claimLeaseExpiresAt')::timestamptz<=statement_timestamp()+interval '300 seconds' THEN
    RETURN NEW;
  END IF;
  -- Existing nonterminal -> terminal completion only, immutable admission
  -- context. The app still has to authorize the write; no automatic drain.
  IF old_status IS NOT NULL AND old_status NOT IN ('COMPLETED','FAILED','CANCELLED')
     AND new_status IN ('COMPLETED','FAILED','CANCELLED') THEN
    CASE TG_TABLE_NAME
      WHEN 'ai_jobs' THEN mutable_fields:=ARRAY['status','completed_at','updated_at','result_json','error_message','actual_cost','actual_duration'];
      WHEN 'ai_coding_tasks' THEN
        mutable_fields:=ARRAY['status','result_summary','commit_sha','updated_at','pull_request_url','coding_status'];
        IF (new_row->>'coding_status') IS DISTINCT FROM (old_row->>'coding_status')
           AND COALESCE(upper(new_row->>'coding_status') IN ('COMPLETED','FAILED','CANCELLED'),false)=false THEN
          RAISE EXCEPTION 'RECOVERY_ADMISSION_CODING_STATUS_FENCED' USING ERRCODE='55000';
        END IF;
      WHEN 'ai_coding_runs' THEN mutable_fields:=ARRAY['status','finished_at','logs','error_message'];
      WHEN 'ai_coding_autonomous_tasks' THEN mutable_fields:=ARRAY['status','last_action','last_error','last_cycle_at','completed_at','updated_at'];
      WHEN 'ai_workflow_executions' THEN mutable_fields:=ARRAY['status','outputs','step_results','error_message','tokens_used','duration_ms','completed_at'];
      WHEN 'ai_coding_bridge_commands' THEN
        mutable_fields:=ARRAY['status','processed_at','updated_at','metadata_json'];
        IF old_status<>'PROCESSING'
           OR old_md->>'claimToken' IS NULL
           OR old_md->>'assignedClientId' IS NULL
           OR old_md->>'claimedBy' IS DISTINCT FROM old_md->>'assignedClientId'
           OR COALESCE(jsonb_typeof(new_md),'')<>'object'
           OR new_md->>'completedBy' IS DISTINCT FROM old_md->>'claimedBy'
           OR COALESCE((old_md->>'claimLeaseExpiresAt')::timestamptz>statement_timestamp(),false)=false
           OR new_md ?| ARRAY['claimToken','claimLeaseExpiresAt']
           OR (old_md-ARRAY['claimToken','claimLeaseExpiresAt','completedBy','completedAt','statusCode','deliveryCode','e2eCode']) IS DISTINCT FROM
              (new_md-ARRAY['claimToken','claimLeaseExpiresAt','completedBy','completedAt','statusCode','deliveryCode','e2eCode']) THEN
          RAISE EXCEPTION 'RECOVERY_ADMISSION_BRIDGE_TERMINAL_CONTEXT' USING ERRCODE='55000';
        END IF;
      ELSE RAISE EXCEPTION 'RECOVERY_ADMISSION_TRIGGER_SCOPE';
    END CASE;
    IF (old_row-mutable_fields)=(new_row-mutable_fields) THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'RECOVERY_ADMISSION_UPDATE_FENCED' USING ERRCODE='55000';
END $$;
REVOKE ALL ON FUNCTION ai_platform.dev_recovery_admission_guard() FROM PUBLIC,aicore_dev_runtime;

-- Refuse unexpected default ACLs (including connected service roles).
-- Do not repair or expand permissions on any existing relation.
DO $acl$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl,pg_catalog.acldefault('r',c.relowner))) a
    WHERE c.oid='ai_platform.dev_recovery_admission_fence'::regclass AND a.grantee<>c.relowner
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner))) a
    WHERE p.oid IN ('ai_platform.dev_recovery_admission_guard()'::regprocedure,
      'ai_platform.dev_recovery_admission_activate(bigint,text)'::regprocedure,
      'ai_platform.dev_recovery_admission_release(bigint,text)'::regprocedure,
      'ai_platform.dev_recovery_admission_assert_layout()'::regprocedure,
      'ai_platform.dev_recovery_admission_readback(bigint,text)'::regprocedure) AND a.grantee<>p.proowner
  ) THEN
    RAISE EXCEPTION 'RECOVERY_ADMISSION_CONTROL_ACL_UNEXPECTED';
  END IF;
END
$acl$;

DO $install$
DECLARE target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'ai_jobs','ai_coding_tasks','ai_coding_runs','ai_coding_autonomous_tasks',
    'ai_coding_bridge_commands','gpt02_canonical_publication_intents','ai_workflow_executions'
  ] LOOP
    EXECUTE format('CREATE TRIGGER dev_recovery_admission_row BEFORE INSERT OR UPDATE OR DELETE ON ai_platform.%I FOR EACH ROW EXECUTE FUNCTION ai_platform.dev_recovery_admission_guard()',target);
    EXECUTE format('CREATE TRIGGER dev_recovery_admission_truncate BEFORE TRUNCATE ON ai_platform.%I FOR EACH STATEMENT EXECUTE FUNCTION ai_platform.dev_recovery_admission_guard()',target);
    EXECUTE format('ALTER TABLE ai_platform.%I ENABLE ALWAYS TRIGGER dev_recovery_admission_row',target);
    EXECUTE format('ALTER TABLE ai_platform.%I ENABLE ALWAYS TRIGGER dev_recovery_admission_truncate',target);
  END LOOP;
END
$install$;
COMMIT;
