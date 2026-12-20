-- Disposable PostgreSQL service ONLY. This fixture does not model real Owner auth,
-- signed native SIGKILL attestation, or production integrations.
CREATE ROLE aicore_dev_runtime NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE TABLE public.ai_tasks (
  id serial PRIMARY KEY, company_id text NOT NULL DEFAULT 'default', task_number text,
  source text NOT NULL DEFAULT 'manual', title text NOT NULL, description text, category text,
  division text, priority text NOT NULL DEFAULT 'medium', status text NOT NULL DEFAULT 'new_inquiry',
  assigned_to text, assigned_to_id integer, assigned_role text, assigned_division text,
  assigned_vendor text, customer_id integer, customer_name text, customer_phone text,
  completed_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER SEQUENCE public.ai_tasks_id_seq RESTART WITH 196;
CREATE TABLE public.ai_execution_jobs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),company_id text NOT NULL,task_id integer NOT NULL);
