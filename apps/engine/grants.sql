-- Run as the owner after every migration. Create the momo_engine login first. It cannot rewrite history or change tables.
GRANT USAGE ON SCHEMA public, drizzle TO momo_engine;
GRANT SELECT ON drizzle.__drizzle_migrations TO momo_engine;
GRANT SELECT ON api_keys, approvers, installation TO momo_engine;
GRANT SELECT, INSERT ON effects, attempts, journals, beneficiaries, limits TO momo_engine;
GRANT SELECT, INSERT, UPDATE ON wallets, holds, balances, operations TO momo_engine;
