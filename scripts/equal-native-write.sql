SELECT payload FROM bench.claim_once($1::text::uuid, $2::text::uuid) AS result(payload) WHERE payload IS NOT NULL;
