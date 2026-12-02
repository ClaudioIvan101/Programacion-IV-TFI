-- Up Migration
ALTER TABLE lead_qualifications ADD COLUMN automatic_facts_hash TEXT;

-- Down Migration
ALTER TABLE lead_qualifications DROP COLUMN automatic_facts_hash;
