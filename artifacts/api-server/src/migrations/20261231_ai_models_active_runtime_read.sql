-- Allow the DEV application runtime to read active AI model registry rows.
-- This mirrors the existing active-provider read policy and grants no write access.
ALTER TABLE ai_platform.ai_models ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS aicore_dev_model_active_read ON ai_platform.ai_models;
CREATE POLICY aicore_dev_model_active_read
  ON ai_platform.ai_models
  FOR SELECT
  TO aicore_dev_runtime
  USING (is_active IS TRUE);
