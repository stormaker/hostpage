-- Run on the MES PostgreSQL server as its database administrator in yihe_mes.
BEGIN;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hostpages') THEN
        CREATE ROLE hostpages LOGIN NOINHERIT;
    END IF;
END
$$;
CREATE SCHEMA IF NOT EXISTS hostpages_directory;
REVOKE ALL ON SCHEMA hostpages_directory FROM PUBLIC;
CREATE OR REPLACE VIEW hostpages_directory.active_users AS
    SELECT id, name, employee_no FROM public.users WHERE is_active AND left_at IS NULL;
REVOKE ALL ON hostpages_directory.active_users FROM PUBLIC;
GRANT CONNECT ON DATABASE yihe_mes TO hostpages;
GRANT USAGE ON SCHEMA hostpages_directory TO hostpages;
GRANT SELECT ON hostpages_directory.active_users TO hostpages;
ALTER ROLE hostpages IN DATABASE yihe_mes SET default_transaction_read_only = on;
COMMIT;
