-- ============================================================================
-- 00_create_dbs.sql
-- Создание баз данных ods, dds, dm для автоматической инициализации PostgreSQL в Docker
-- ============================================================================

SELECT 'CREATE DATABASE ods'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'ods');

SELECT 'CREATE DATABASE dds'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'dds');

SELECT 'CREATE DATABASE dm'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'dm');
