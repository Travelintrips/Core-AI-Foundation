-- Disposable fixture: only the referenced task PK is stubbed; command DDL is copied from the pinned Core schema service.
CREATE SCHEMA ai_platform;
CREATE TABLE ai_platform.ai_coding_tasks(id uuid PRIMARY KEY);
CREATE TABLE IF NOT EXISTS ai_platform.ai_coding_bridge_commands (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      task_id UUID REFERENCES ai_platform.ai_coding_tasks(id) ON DELETE SET NULL,
      external_command_id TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'chatgpt',
      command_type TEXT NOT NULL DEFAULT 'INSTRUCTION',
      instruction TEXT NOT NULL,
      authority_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      status TEXT NOT NULL DEFAULT 'RECEIVED',
      received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      processed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT ai_coding_bridge_commands_status_check
        CHECK (status IN ('RECEIVED','PROCESSING','COMPLETED','FAILED','CANCELLED'))
    );

