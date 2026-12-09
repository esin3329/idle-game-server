CREATE SCHEMA bench;
CREATE TABLE bench.wallet (owner uuid PRIMARY KEY, balance integer NOT NULL DEFAULT 0);
CREATE TABLE bench.claim (owner uuid NOT NULL REFERENCES bench.wallet, request_key uuid NOT NULL, result text, PRIMARY KEY (owner, request_key));

CREATE FUNCTION bench.claim_once(subject uuid, request_key uuid) RETURNS text LANGUAGE plpgsql AS $$
DECLARE response text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM bench.wallet WHERE owner = subject) THEN RETURN NULL; END IF;
  INSERT INTO bench.claim(owner, request_key) VALUES (subject, $2) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    SELECT c.result INTO response FROM bench.claim c WHERE c.owner = subject AND c.request_key = $2;
    RETURN response;
  END IF;
  UPDATE bench.wallet SET balance = balance + 1 WHERE owner = subject
    RETURNING json_build_object('balance', balance)::text INTO response;
  UPDATE bench.claim c SET result = response WHERE c.owner = subject AND c.request_key = $2;
  RETURN response;
END;
$$;
