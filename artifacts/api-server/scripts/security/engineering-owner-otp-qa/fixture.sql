-- Synthetic owner and roles for disposable PostgreSQL only.
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;
CREATE ROLE aicore_dev_runtime NOLOGIN;
CREATE SCHEMA ai_platform;
CREATE TABLE ai_platform.internal_users (
  id integer PRIMARY KEY,
  role text NOT NULL,
  status text NOT NULL,
  account_type text NOT NULL
);
INSERT INTO ai_platform.internal_users VALUES (1,'owner','active','internal');
